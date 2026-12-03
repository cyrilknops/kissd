import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kissd-infisical-'));
process.env.DATA_DIR = path.join(root, 'data');
const {
  parseMarker,
  readMarker,
  validateSettings,
  fetchSecrets,
  testConnection,
  createMasker,
  maskStream,
  projectSecrets,
  isComposeCommand,
  InfisicalError,
  MASK,
} = await import('../src/infisical.js');
after(() => fs.rm(root, { recursive: true, force: true }));

// Fake values. Built from parts so a secret scanner does not flag this file.
const CLIENT_SECRET = ['client', 'secret', 'value', '42'].join('-');
const DB_PASSWORD = ['db', 'pass', 'word', 'XYZ'].join('_');
const settings = {
  domain: 'https://secrets.example.test',
  projectId: 'proj-1',
  environment: 'prod',
  clientId: 'client-1',
  clientSecret: CLIENT_SECRET,
};

function json(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

// A fake Infisical. Records each call so the tests can check the requests.
function fakeInfisical({ login = json(200, { accessToken: 'tok' }), secrets } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).endsWith('/api/v1/auth/universal-auth/login')) {
      return typeof login === 'function' ? login() : login;
    }
    return typeof secrets === 'function' ? secrets(url) : secrets;
  };
  return { fetchImpl, calls };
}

// --- marker -----------------------------------------------------------------

test('an empty marker uses /<folder name> and the Settings environment', () => {
  assert.deepEqual(parseMarker('', '/srv/docker/shop'), { path: '/shop', env: null });
});

test('a marker can set the folder and the environment, with comments and quotes', () => {
  const text = '# comment\n\nINFISICAL_PATH="/apps/shop"\nINFISICAL_ENV=dev\n';
  assert.deepEqual(parseMarker(text, '/srv/x'), { path: '/apps/shop', env: 'dev' });
});

test('a marker refuses unknown keys, repeated keys and lines without =', () => {
  assert.throws(() => parseMarker('API_KEY=abc', '/srv/x'), InfisicalError);
  assert.throws(() => parseMarker('INFISICAL_PATH=/a\nINFISICAL_PATH=/b', '/srv/x'), /twice/);
  assert.throws(() => parseMarker('INFISICAL_PATH', '/srv/x'), InfisicalError);
});

test('a marker refuses unsafe folders and environments', () => {
  for (const bad of ['/a/../b', 'relative', '/a//b', '/a/./b', '/a b', '/a;rm', '/..']) {
    assert.throws(() => parseMarker(`INFISICAL_PATH=${bad}`, '/srv/x'), InfisicalError, bad);
  }
  assert.throws(() => parseMarker('INFISICAL_ENV=pr od', '/srv/x'), InfisicalError);
  assert.throws(() => parseMarker('', '/srv/bad name'), InfisicalError);
});

test('readMarker returns null without a file and refuses links, folders and big files', async () => {
  const dir = path.join(root, 'proj');
  await fs.mkdir(dir, { recursive: true });
  assert.equal(await readMarker(dir), null);
  assert.equal(await readMarker('relative/path'), null);

  await fs.writeFile(path.join(root, 'target'), 'INFISICAL_PATH=/x\n');
  await fs.symlink(path.join(root, 'target'), path.join(dir, '.infisical'));
  await assert.rejects(readMarker(dir), /link/);
  await fs.rm(path.join(dir, '.infisical'));

  await fs.mkdir(path.join(dir, '.infisical'));
  await assert.rejects(readMarker(dir), /regular file/);
  await fs.rmdir(path.join(dir, '.infisical'));

  await fs.writeFile(path.join(dir, '.infisical'), '#'.repeat(5000));
  await assert.rejects(readMarker(dir), /4 KB/);

  await fs.writeFile(path.join(dir, '.infisical'), '');
  assert.deepEqual(await readMarker(dir), { path: '/proj', env: null });
});

// --- settings ---------------------------------------------------------------

test('settings keep only https origins and safe identifiers', () => {
  const ok = validateSettings({ ...settings, domain: 'https://secrets.example.test/', extra: 1 });
  assert.equal(ok.domain, 'https://secrets.example.test');
  assert.equal('extra' in ok, false);
  assert.equal(validateSettings({ domain: '' }).environment, 'prod');
  for (const domain of [
    'http://secrets.example.test',
    'https://u:p@secrets.example.test',
    'https://secrets.example.test/api',
    'https://secrets.example.test?x=1',
    'secrets.example.test',
  ]) {
    assert.throws(() => validateSettings({ ...settings, domain }), InfisicalError, domain);
  }
  assert.throws(() => validateSettings({ ...settings, projectId: 'a b' }), InfisicalError);
  assert.throws(() => validateSettings({ ...settings, clientId: 'x;y' }), InfisicalError);
  assert.throws(() => validateSettings({ ...settings, environment: 'p/d' }), InfisicalError);
  assert.throws(() => validateSettings({ ...settings, clientSecret: 'a\nb' }), InfisicalError);
});

test('the settings store redacts the client secret and drops it on a domain change', async () => {
  const store = await import('../src/config.js');
  store.applyPatch({ infisical: { ...settings } });
  const red = store.redact(store.load());
  assert.equal(red.infisical.clientSecret, '');
  assert.equal(red.infisical.clientSecretSet, true);
  assert.equal(JSON.stringify(red).includes(CLIENT_SECRET), false);

  // A blank secret keeps the stored one.
  store.applyPatch({ infisical: { projectId: 'proj-2', clientSecret: '' } });
  assert.equal(store.load().infisical.clientSecret, CLIENT_SECRET);

  // A new domain without a new secret clears the stored one.
  store.applyPatch({ infisical: { domain: 'https://other.example.test', clientSecret: '' } });
  assert.equal(store.load().infisical.clientSecret, '');

  store.applyPatch({ infisical: { clientSecret: CLIENT_SECRET } });
  store.applyPatch({ infisical: { clientSecret: '__CLEAR__' } });
  assert.equal(store.load().infisical.clientSecret, '');

  assert.throws(() => store.applyPatch({ infisical: { domain: 'http://plain.example.test' } }));
});

// --- client -----------------------------------------------------------------

test('fetchSecrets logs in, reads one folder and lets folder secrets win over imports', async () => {
  const { fetchImpl, calls } = fakeInfisical({
    secrets: json(200, {
      imports: [
        { secrets: [{ secretKey: 'SHARED', secretValue: 'from-import' }, { secretKey: 'ONLY_IMPORT', secretValue: 'i' }] },
      ],
      secrets: [
        { secretKey: 'SHARED', secretValue: 'from-folder' },
        { secretKey: 'DB_PASSWORD', secretValue: DB_PASSWORD },
        { secretKey: 'bad-name', secretValue: 'x' },
        { secretKey: '1BAD', secretValue: 'x' },
        { secretKey: 'NOT_STRING', secretValue: 5 },
      ],
    }),
  });
  const { values, skipped } = await fetchSecrets(settings, { path: '/shop', env: 'dev' }, { fetchImpl });
  assert.deepEqual(values, { SHARED: 'from-folder', ONLY_IMPORT: 'i', DB_PASSWORD });
  assert.equal(skipped, 3);

  assert.equal(calls[0].url, 'https://secrets.example.test/api/v1/auth/universal-auth/login');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.redirect, 'error');
  assert.deepEqual(JSON.parse(calls[0].init.body), { clientId: 'client-1', clientSecret: CLIENT_SECRET });
  const read = new URL(calls[1].url);
  assert.equal(read.pathname, '/api/v3/secrets/raw');
  assert.equal(read.searchParams.get('workspaceId'), 'proj-1');
  assert.equal(read.searchParams.get('environment'), 'dev');
  assert.equal(read.searchParams.get('secretPath'), '/shop');
  assert.equal(read.searchParams.get('expandSecretReferences'), 'false');
  assert.equal(read.searchParams.get('include_imports'), 'true');
  assert.equal(calls[1].init.headers.authorization, 'Bearer tok');
});

test('fetchSecrets fails closed without settings, on a bad login and on a timeout', async () => {
  await assert.rejects(
    fetchSecrets({ ...settings, clientSecret: '' }, { path: '/x', env: null }, { fetchImpl: async () => assert.fail() }),
    /not set up in Settings/,
  );

  const denied = fakeInfisical({ login: json(401, { message: `bad ${CLIENT_SECRET}` }) });
  const err = await fetchSecrets(settings, { path: '/x', env: null }, denied).catch((e) => e);
  assert.ok(err instanceof InfisicalError);
  assert.match(err.message, /login failed: HTTP 401/);
  assert.equal(err.message.includes(CLIENT_SECRET), false, 'Never echo the client secret');

  const timeout = fakeInfisical({
    login: () => {
      throw Object.assign(new Error('timed out'), { name: 'TimeoutError' });
    },
  });
  await assert.rejects(fetchSecrets(settings, { path: '/x', env: null }, timeout), /no answer in 10 s/);

  const offline = fakeInfisical({
    login: () => {
      throw new TypeError(`fetch failed ${CLIENT_SECRET}`);
    },
  });
  const e2 = await fetchSecrets(settings, { path: '/x', env: null }, offline).catch((e) => e);
  assert.match(e2.message, /cannot reach Infisical/);
  assert.equal(e2.message.includes(CLIENT_SECRET), false);

  const noToken = fakeInfisical({ login: json(200, {}) });
  await assert.rejects(fetchSecrets(settings, { path: '/x', env: null }, noToken), /no access token/);

  const readError = fakeInfisical({ secrets: json(403, { secrets: [{ secretKey: 'A', secretValue: DB_PASSWORD }] }) });
  const e3 = await fetchSecrets(settings, { path: '/x', env: null }, readError).catch((e) => e);
  assert.match(e3.message, /HTTP 403/);
  assert.equal(e3.message.includes(DB_PASSWORD), false);

  const badJson = fakeInfisical({ secrets: { ok: true, status: 200, json: async () => { throw new SyntaxError('x'); } } });
  await assert.rejects(fetchSecrets(settings, { path: '/x', env: null }, badJson), /not valid JSON/);

  const shape = fakeInfisical({ secrets: json(200, { nope: true }) });
  await assert.rejects(fetchSecrets(settings, { path: '/x', env: null }, shape), /unexpected answer/);
});

test('testConnection returns the number of keys only', async () => {
  const { fetchImpl, calls } = fakeInfisical({
    secrets: json(200, { secrets: [{ secretKey: 'A', secretValue: DB_PASSWORD }, { secretKey: 'B', secretValue: 'b' }] }),
  });
  const result = await testConnection(settings, { fetchImpl });
  assert.deepEqual(result, { count: 2 });
  assert.equal(new URL(calls[1].url).searchParams.get('secretPath'), '/');
  await assert.rejects(testConnection({ ...settings, projectId: '' }), /Fill in/);
});

// --- masking ----------------------------------------------------------------

test('the mask hides values of 6 characters or more and keeps short ones', () => {
  const mask = createMasker({ A: DB_PASSWORD, B: 'true', C: 'abc123' });
  assert.equal(mask(`pw=${DB_PASSWORD} flag=true id=abc123`), `pw=${MASK} flag=true id=${MASK}`);
});

test('the stream mask hides a value that is split over two chunks', () => {
  const mask = createMasker({ A: DB_PASSWORD });
  const out = [];
  const stream = maskStream((t) => out.push(t), mask);
  stream.write(`start ${DB_PASSWORD.slice(0, 5)}`);
  stream.write(`${DB_PASSWORD.slice(5)} end\n`);
  stream.write('tail db_');
  stream.flush();
  const text = out.join('');
  assert.equal(text, `start ${MASK} end\ntail db_`);
  assert.equal(text.includes(DB_PASSWORD), false);
});

test('only docker compose commands get the values', () => {
  assert.equal(isComposeCommand(['docker', 'compose', 'up']), true);
  assert.equal(isComposeCommand(['docker', 'exec', 'x']), false);
  assert.equal(isComposeCommand(['curl', 'x']), false);
  assert.equal(isComposeCommand(null), false);
});

test('projectSecrets returns an empty set without a marker and values with one', async () => {
  const dir = path.join(root, 'shop');
  await fs.mkdir(dir, { recursive: true });
  const none = await projectSecrets(dir, settings, { fetchImpl: async () => assert.fail('no call') });
  assert.deepEqual(none.env, {});
  assert.equal(none.marker, null);

  await fs.writeFile(path.join(dir, '.infisical'), '');
  const { fetchImpl } = fakeInfisical({ secrets: json(200, { secrets: [{ secretKey: 'DB_PASSWORD', secretValue: DB_PASSWORD }] }) });
  const got = await projectSecrets(dir, settings, { fetchImpl });
  assert.deepEqual(got.env, { DB_PASSWORD });
  assert.equal(got.mask(DB_PASSWORD), MASK);
});
