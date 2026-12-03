import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// End-to-end through compose.js with a fake `docker` binary: the values must
// reach the compose process of a marked project, and only that project.
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kissd-infisical-compose-'));
process.env.DATA_DIR = path.join(root, 'data');
const log = path.join(root, 'calls.jsonl');
const DB_PASSWORD = ['fake', 'db', 'value', '991'].join('-');
const CLIENT_SECRET = ['fake', 'client', 'secret'].join('-');

await fs.mkdir(path.join(root, 'bin'));
await fs.writeFile(
  path.join(root, 'bin/docker'),
  `#!${process.execPath}
import fs from 'node:fs';
const a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args: a, cwd: process.cwd(), value: process.env.DB_PASSWORD ?? null }) + '\\n');
// Print the value, so the test can check that the browser output masks it.
if (process.env.DB_PASSWORD) process.stdout.write('using ' + process.env.DB_PASSWORD + '\\n');
`,
  { mode: 0o700 },
);
process.env.PATH = path.join(root, 'bin') + path.delimiter + process.env.PATH;

const shop = path.join(root, 'shop');
const plain = path.join(root, 'plain');
const self = path.join(root, 'kissd');
for (const dir of [shop, plain, self]) {
  await fs.mkdir(dir);
  await fs.writeFile(path.join(dir, 'compose.yml'), 'services: {}\n');
}

const { docker, SELF_NAME } = await import('../src/docker.js');
const dockerApi = await import('../src/docker.js');
const compose = await import('../src/compose.js');
const store = await import('../src/config.js');

const container = (name, project, dir) => ({
  Names: [`/${name}`],
  State: 'running',
  Labels: {
    'com.docker.compose.project': project,
    'com.docker.compose.project.working_dir': dir,
    'com.docker.compose.project.config_files': path.join(dir, 'compose.yml'),
    'com.docker.compose.service': 'app',
  },
});
docker.listContainers = async () => [
  container('shop-app', 'shop', shop),
  container('plain-app', 'plain', plain),
  container(SELF_NAME, 'kissd', self),
];

let fetchCalls = 0;
globalThis.fetch = async (url) => {
  fetchCalls += 1;
  if (String(url).endsWith('/login')) return { ok: true, status: 200, json: async () => ({ accessToken: 't' }) };
  return {
    ok: true,
    status: 200,
    json: async () => ({ secrets: [{ secretKey: 'DB_PASSWORD', secretValue: DB_PASSWORD }] }),
  };
};

const configure = (clientSecret = CLIENT_SECRET) =>
  store.applyPatch({
    infisical: {
      domain: 'https://secrets.example.test',
      projectId: 'p',
      environment: 'prod',
      clientId: 'c',
      clientSecret: clientSecret || '__CLEAR__',
    },
  });

const calls = async () =>
  (await fs.readFile(log, 'utf8').catch(() => ''))
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(JSON.parse);

beforeEach(async () => {
  await fs.rm(log, { force: true });
  await fs.rm(path.join(self, '.infisical'), { force: true });
  await fs.writeFile(path.join(shop, '.infisical'), 'INFISICAL_PATH=/shop\n');
  fetchCalls = 0;
  configure();
});
after(() => fs.rm(root, { recursive: true, force: true }));

test('Update gives the values to every compose step of a marked project and masks them', async () => {
  let out = '';
  const code = await compose.update('shop', (t) => (out += t));
  assert.equal(code, 0);
  const runs = await calls();
  assert.deepEqual(
    runs.map((r) => r.args.find((a) => ['pull', 'up'].includes(a))),
    ['pull', 'up'],
  );
  assert.ok(runs.every((r) => r.value === DB_PASSWORD), 'Each compose step must get the value');
  assert.equal(out.includes(DB_PASSWORD), false, 'The browser output must not show the value');
  assert.match(out, /using ••••/);
});

test('a project without a marker runs compose as before, without a call to Infisical', async () => {
  const code = await compose.update('plain', () => {});
  assert.equal(code, 0);
  assert.ok((await calls()).every((r) => r.value === null));
  assert.equal(fetchCalls, 0);
});

test('Save & apply, Restart all and the compose validation also get the values', async () => {
  assert.equal(await compose.apply('shop', () => {}), 0);
  assert.equal(await compose.restart('shop', () => {}), 0);
  const file = path.join(shop, 'compose.yml');
  const { mtimeMs } = await fs.stat(file);
  const saved = await compose.write(file, 'services: {}\n# edit\n', mtimeMs);
  assert.equal(saved.valid, true);
  const runs = await calls();
  assert.deepEqual(
    runs.map((r) => r.args.find((a) => ['up', 'restart', 'config'].includes(a))),
    ['up', 'restart', 'config'],
  );
  assert.ok(runs.every((r) => r.value === DB_PASSWORD));
});

test('a single-container update gets the values that the route resolves', async () => {
  const secrets = await compose.secretsFor(shop);
  let out = '';
  const code = await dockerApi.update(
    { project: 'shop', workdir: shop, files: [path.join(shop, 'compose.yml')], service: 'app' },
    (t) => (out += t),
    secrets,
  );
  assert.equal(code, 0);
  assert.ok((await calls()).every((r) => r.value === DB_PASSWORD));
  assert.equal(out.includes(DB_PASSWORD), false);
});

test('fail closed: no compose command runs when the secrets are not available', async () => {
  configure('');
  await assert.rejects(compose.update('shop', () => {}), /not set up in Settings/);
  await assert.rejects(compose.apply('shop', () => {}), /not set up in Settings/);
  await assert.rejects(compose.restart('shop', () => {}), /not set up in Settings/);
  const file = path.join(shop, 'compose.yml');
  const before = await fs.readFile(file, 'utf8');
  await assert.rejects(compose.write(file, 'services: {}\n# x\n', (await fs.stat(file)).mtimeMs));
  assert.equal(await fs.readFile(file, 'utf8'), before, 'The file must not change');
  assert.deepEqual(await calls(), []);

  configure();
  await fs.writeFile(path.join(shop, '.infisical'), 'INFISICAL_PATH=/../etc\n');
  await assert.rejects(compose.update('shop', () => {}), /folder must start/);
  assert.deepEqual(await calls(), []);
});

test('the project list shows the marker, a leftover .env and an invalid marker', async () => {
  await fs.writeFile(path.join(shop, '.env'), 'X=1\n');
  await fs.writeFile(path.join(plain, '.infisical'), 'SOMETHING=1\n');
  try {
    const list = await compose.projects();
    const byName = Object.fromEntries(list.map((p) => [p.project, p]));
    assert.deepEqual(byName.shop.infisical, { path: '/shop', env: null, envFilePresent: true });
    assert.equal(byName.plain.infisical, null);
    assert.match(byName.plain.infisicalError, /INFISICAL_PATH or INFISICAL_ENV/);
    assert.equal(JSON.stringify(list).includes(DB_PASSWORD), false);
  } finally {
    await fs.rm(path.join(shop, '.env'));
    await fs.rm(path.join(plain, '.infisical'));
  }
});

test('the project that runs kissd refuses a marker instead of a run without values', async () => {
  await fs.writeFile(path.join(self, '.infisical'), '');
  await assert.rejects(compose.update('kissd', () => {}), /cannot use \.infisical/);
  await assert.rejects(compose.restart('kissd', () => {}), /cannot use \.infisical/);
  assert.deepEqual(await calls(), []);
});
