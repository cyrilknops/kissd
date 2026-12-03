import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fss from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import cookieParser from 'cookie-parser';

// Credentials and storage belong only to this test process.
process.env.KISSD_ADMIN_PASSWORD = 'fixture-only-password';
process.env.KISSD_JWT_SECRET = 'fixture-only-signing-key-for-guarded-approval-tests';
process.env.DATA_DIR = fss.mkdtempSync(path.join(os.tmpdir(), 'kissd-approval-data-'));
after(() => fss.rmSync(process.env.DATA_DIR, { recursive: true, force: true }));

const guarded = await import('../src/guarded-updates.js');
const approval = await import('../src/guarded-approval.js');
const diffs = await import('../src/config-diff.js');
const routes = await import('../src/guarded-routes.js');
const { buildLoadoutPolicy } = await import('../src/loadout-policy.js');
const auth = await import('../src/auth.js');

const REV = 'a'.repeat(40);
const OTHER_REV = 'b'.repeat(40);
const CI = 'https://github.com/iwg-it/iwg/actions/runs/123456';
const ORIGIN = 'https://dev.loadout.test';
// Fake secret values. No real secret is in this file.
const SECRET = 'fixture-infisical-value-one';
const ROTATED = 'fixture-infisical-value-two';
const ENV_SECRET = 'fixture-dotenv-value-xyz';
const pin = (c) => `registry.test/loadout@sha256:${c.repeat(64)}`;

function loadoutConfig(secret = SECRET) {
  return {
    name: 'lo',
    services: {
      'lo-api': {
        image: pin('1'),
        environment: { DB_PASSWORD: secret, MODE: 'prod' },
        command: ['node', `--token=${ENV_SECRET}`],
      },
      'lo-api-replica': { image: pin('1'), environment: { DB_PASSWORD: secret } },
      'lo-web': { image: pin('2'), ports: [{ published: '8080', target: 80 }] },
      'lo-postgres': { image: 'postgres:16-alpine', environment: { POSTGRES_PASSWORD: secret } },
    },
  };
}

async function fixture(t, { name = 'lo', loadout = true, revisionLabel = REV, config } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kissd-approval-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'compose.json');
  const cfg = config ?? (loadout ? loadoutConfig() : { services: { app: { image: pin('3') }, db: { image: 'postgres:16' } } });
  await fs.writeFile(file, JSON.stringify(cfg), { mode: 0o600 });
  await fs.writeFile(path.join(dir, '.env'), `TOKEN=${ENV_SECRET}\n`, { mode: 0o600 });
  const project = {
    project: name,
    workdir: dir,
    files: [file],
    services: Object.keys(cfg.services).sort(),
    hasSelf: false,
  };
  const calls = [];
  const state = { secrets: { DB_PASSWORD: SECRET }, label: revisionLabel };
  const run = async (argv) => {
    calls.push(argv);
    if (argv[1] === 'compose' && argv.includes('config'))
      return { stdout: await fs.readFile(file, 'utf8') };
    if (argv[1] === 'image' && argv[2] === 'inspect')
      return {
        stdout: JSON.stringify([{ Config: { Labels: { 'org.opencontainers.image.revision': state.label } } }]),
      };
    throw Error('Unexpected command');
  };
  const context = () => ({ run, secrets: state.secrets, dataDir: process.env.DATA_DIR });
  const setConfig = (c) => fs.writeFile(file, JSON.stringify(c));
  const readPolicyFile = async () =>
    JSON.parse(await fs.readFile(path.join(dir, 'kissd-update.json'), 'utf8'));
  return { dir, file, project, run, calls, state, context, setConfig, readPolicyFile };
}

const releaseInput = (extra = {}) => ({
  revision: REV,
  origin: ORIGIN,
  ciRun: CI,
  compatible: true,
  latest: false,
  ...extra,
});

async function mode(file) {
  return (await fs.stat(file)).mode & 0o777;
}

// --- hash version 2 ----------------------------------------------------------

test('hash version 2 counts Infisical key names, not values', () => {
  const services = ['lo-api', 'lo-api-replica', 'lo-web'];
  const a = loadoutConfig(SECRET);
  const b = loadoutConfig(ROTATED);
  const v1 = (c) => guarded.configurationHash(c, services);
  const v2 = (c, secrets) => guarded.configurationHash(c, services, { version: 2, secrets });
  assert.equal(v1(a), guarded.configurationHash(a, services, { version: 1 }));
  assert.notEqual(v1(a), v1(b), 'version 1 still counts the values');
  assert.equal(v2(a, { DB_PASSWORD: SECRET }), v2(b, { DB_PASSWORD: ROTATED }), 'rotation keeps the hash');
  const added = loadoutConfig(SECRET);
  added.services['lo-api'].environment.NEW_KEY = 'fixture-new-value';
  assert.notEqual(
    v2(a, { DB_PASSWORD: SECRET }),
    v2(added, { DB_PASSWORD: SECRET, NEW_KEY: 'fixture-new-value' }),
    'a new key changes the hash',
  );
  const literal = loadoutConfig(SECRET);
  literal.services['lo-api'].environment.MODE = 'staging';
  assert.notEqual(v2(a, { DB_PASSWORD: SECRET }), v2(literal, { DB_PASSWORD: SECRET }), 'other values still count');
  assert.throws(() => guarded.configurationHash(a, services, { version: 3 }), /version/);
});

test('placeholders replace the longest value first and leave other strings alone', () => {
  const out = guarded.withSecretPlaceholders(
    { a: 'x-fixture-long-value-y', b: ['fixture-long'], c: 5, d: null, e: 'plain' },
    { SHORT: 'fixture-long', LONG: 'fixture-long-value', EMPTY: '' },
  );
  assert.deepEqual(out, {
    a: 'x-<infisical:LONG>-y',
    b: ['<infisical:SHORT>'],
    c: 5,
    d: null,
    e: 'plain',
  });
});

test('policy validation accepts hash version 2 and refuses other versions', async (t) => {
  const f = await fixture(t);
  const policy = buildLoadoutPolicy({
    prefix: 'lo',
    origin: ORIGIN,
    revision: REV,
    config: loadoutConfig(),
    secrets: f.state.secrets,
  });
  assert.equal(policy.hashVersion, 2);
  await fs.writeFile(path.join(f.dir, 'kissd-update.json'), JSON.stringify(policy), { mode: 0o600 });
  assert.equal((await guarded.readPolicy(f.project)).hashVersion, 2);
  await fs.writeFile(path.join(f.dir, 'kissd-update.json'), JSON.stringify({ ...policy, hashVersion: 3 }));
  await assert.rejects(guarded.readPolicy(f.project), /Invalid guarded update policy/);
});

test('a guarded update uses the hash version of its policy', async (t) => {
  const f = await fixture(t);
  const services = ['lo-api', 'lo-api-replica', 'lo-web'];
  const base = buildLoadoutPolicy({ prefix: 'lo', origin: ORIGIN, revision: REV, config: loadoutConfig(), secrets: f.state.secrets });
  await f.setConfig(loadoutConfig(ROTATED));
  const attempt = (policy, secrets) =>
    guarded
      .createGuardedUpdater({
        run: f.run,
        secrets,
        inspect: async () => {
          throw Error('fixture stop after the hash check');
        },
      })
      .update(f.project, policy, () => {});
  // Version 2: the rotated value passes the hash check.
  await assert.rejects(attempt(base, { DB_PASSWORD: ROTATED }), /fixture stop after the hash check/);
  // Version 1: the same rotation stops the update and points to Settings.
  const v1 = { ...base, configurationHash: guarded.configurationHash(loadoutConfig(), services) };
  delete v1.hashVersion;
  await assert.rejects(attempt(v1, { DB_PASSWORD: ROTATED }), /Settings → Guarded projects/);
});

// --- approvals ---------------------------------------------------------------

test('a full approval creates the first policy, a snapshot and private files', async (t) => {
  const f = await fixture(t);
  const result = await approval.approveLoadout(f.project, releaseInput(), f.context());
  assert.equal(result.type, 'release');
  assert.equal(result.revision, REV);
  const policy = await f.readPolicyFile();
  assert.deepEqual(
    policy,
    buildLoadoutPolicy({ prefix: 'lo', origin: ORIGIN, revision: REV, ciRun: CI, config: loadoutConfig(), secrets: f.state.secrets }),
  );
  assert.equal(await mode(path.join(f.dir, 'kissd-update.json')), 0o600);
  assert.equal(await mode(path.join(f.dir, '.kissd', diffs.SNAPSHOT_FILE)), 0o600);
  assert.equal(await mode(path.join(process.env.DATA_DIR, diffs.KEY_FILE)), 0o600);
  await assert.rejects(fs.access(path.join(f.dir, '.kissd', 'update.lock')));
  const snapshot = await fs.readFile(path.join(f.dir, '.kissd', diffs.SNAPSHOT_FILE), 'utf8');
  for (const value of [SECRET, ENV_SECRET]) assert.equal(snapshot.includes(value), false);
});

test('a second full approval keeps the previous policy as a private backup', async (t) => {
  const f = await fixture(t);
  await approval.approveLoadout(f.project, releaseInput(), f.context());
  f.state.label = OTHER_REV;
  await approval.approveLoadout(f.project, releaseInput({ revision: OTHER_REV, latest: true }), f.context());
  const policy = await f.readPolicyFile();
  assert.equal(policy.approvedRevision, OTHER_REV);
  assert.ok(policy.imageTags);
  const backups = (await fs.readdir(path.join(f.dir, '.kissd'))).filter((n) => n.startsWith('previous-policy-'));
  assert.equal(backups.length, 1);
  assert.equal(JSON.parse(await fs.readFile(path.join(f.dir, '.kissd', backups[0]), 'utf8')).approvedRevision, REV);
  assert.equal(await mode(path.join(f.dir, '.kissd', backups[0])), 0o600);
});

test('accept configuration changes only the hash and the hash version', async (t) => {
  const f = await fixture(t);
  await approval.approveLoadout(f.project, releaseInput(), f.context());
  const before = await f.readPolicyFile();
  const changed = loadoutConfig();
  changed.services['lo-api'].environment.MODE = 'maintenance';
  await f.setConfig(changed);
  const status = await approval.projectStatus(f.project, f.context);
  assert.equal(status.status, 'changed');
  const result = await approval.acceptConfiguration(f.project, f.context());
  assert.equal(result.type, 'configuration');
  const after = await f.readPolicyFile();
  assert.notEqual(after.configurationHash, before.configurationHash);
  assert.deepEqual({ ...after, configurationHash: null }, { ...before, configurationHash: null });
  assert.equal((await approval.projectStatus(f.project, f.context)).status, 'approved');
});

test('accept configuration moves a version 1 policy to version 2', async (t) => {
  const f = await fixture(t, { loadout: false });
  const services = ['app'];
  const config = JSON.parse(await fs.readFile(f.file, 'utf8'));
  const policy = {
    version: 1,
    backwardCompatible: true,
    services,
    database: 'db',
    approvedRevision: REV,
    approvedImages: { app: config.services.app.image },
    configurationHash: guarded.configurationHash(config, services),
    preflight: [{ name: 'p', argv: ['true'], expect: '' }],
    health: [{ name: 'h', argv: ['true'], expect: '' }],
  };
  await fs.writeFile(path.join(f.dir, 'kissd-update.json'), JSON.stringify(policy), { mode: 0o600 });
  assert.equal((await approval.projectStatus(f.project, f.context)).status, 'approved');
  await approval.acceptConfiguration(f.project, f.context());
  const after = await f.readPolicyFile();
  assert.equal(after.hashVersion, 2);
  assert.equal(after.approvedRevision, REV);
  // A generic guarded project cannot get a release approval in the UI.
  await assert.rejects(approval.approveLoadout(f.project, releaseInput(), f.context()), /Loadout/);
});

test('helper and Settings give the same approval input', () => {
  const fromHelper = approval.helperInput([
    '--project', 'lo', '--revision', REV, '--origin', ORIGIN, '--ci-run', CI, '--backward-compatible', '--latest',
  ]);
  assert.equal(fromHelper.project, 'lo');
  assert.deepEqual(
    fromHelper.input,
    routes.approvalInput({ revision: ` ${REV} `, origin: ORIGIN, ciRun: CI, compatible: true, latest: true, extra: 'ignored' }),
  );
  assert.deepEqual(routes.approvalInput({ compatible: 'true' }).compatible, false);
  assert.throws(() => approval.helperInput(['--force']), /Unknown argument/);
});

test('approvals refuse unsafe input and unsafe project states', async (t) => {
  const f = await fixture(t);
  const ctx = f.context();
  await assert.rejects(approval.approveLoadout(f.project, releaseInput({ compatible: false }), ctx), /Confirm/);
  await assert.rejects(approval.approveLoadout(f.project, releaseInput({ ciRun: 'https://github.com/other/repo/actions/runs/1' }), ctx), /CI run/);
  await assert.rejects(approval.approveLoadout(f.project, releaseInput({ revision: 'abc' }), ctx), /revision/);
  await assert.rejects(approval.approveLoadout(f.project, releaseInput({ origin: 'http://dev.loadout.test' }), ctx), /HTTPS/);
  await assert.rejects(approval.approveLoadout({ ...f.project, hasSelf: true }, releaseInput(), ctx), /Loadout/);
  await assert.rejects(approval.acceptConfiguration({ ...f.project, hasSelf: true }, ctx), /kissd/);
  await assert.rejects(approval.acceptConfiguration(f.project, ctx), /no guarded update policy/);

  f.state.label = OTHER_REV;
  await assert.rejects(approval.approveLoadout(f.project, releaseInput(), ctx), /revision label/);
  f.state.label = REV;

  const unpinned = loadoutConfig();
  unpinned.services['lo-web'].image = 'registry.test/loadout:latest';
  await f.setConfig(unpinned);
  await assert.rejects(approval.approveLoadout(f.project, releaseInput(), ctx), /Pin every application image/);
  await f.setConfig(loadoutConfig());

  await fs.mkdir(path.join(f.dir, '.kissd'), { mode: 0o700, recursive: true });
  await fs.writeFile(path.join(f.dir, '.kissd', 'update.lock'), '{}', { mode: 0o600 });
  await assert.rejects(approval.approveLoadout(f.project, releaseInput(), ctx), /recovery/);
  assert.equal((await approval.projectStatus(f.project, f.context)).status, 'busy');
  await assert.rejects(fs.access(path.join(f.dir, 'kissd-update.json')), 'no policy was written');
});

test('approvals refuse while kissd maintenance or an update runs', async (t) => {
  const f = await fixture(t);
  let release;
  const held = guarded.withMaintenance(() => new Promise((r) => (release = r)));
  while (!release) await new Promise((r) => setImmediate(r));
  await assert.rejects(approval.approveLoadout(f.project, releaseInput(), f.context()), /running/);
  release();
  await held;
});

test('project status lists Loadout candidates, invalid policies and Infisical errors', async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await approval.projectStatus(f.project, f.context), {
    project: 'lo',
    loadout: true,
    status: 'candidate',
    policy: null,
  });
  const plain = await fixture(t, { loadout: false, name: 'plain' });
  assert.equal(await approval.projectStatus(plain.project, plain.context), null);
  await approval.approveLoadout(f.project, releaseInput(), f.context());
  const ok = await approval.projectStatus(f.project, f.context);
  assert.equal(ok.status, 'approved');
  assert.equal(ok.policy.origin, ORIGIN);
  assert.equal(ok.policy.ciRun, CI);
  assert.equal(ok.policy.hashVersion, 2);
  const failing = await approval.projectStatus(f.project, () => {
    throw Error('Infisical login failed: HTTP 401');
  });
  assert.equal(failing.status, 'error');
  await fs.writeFile(path.join(f.dir, 'kissd-update.json'), '{', { mode: 0o600 });
  assert.equal((await approval.projectStatus(f.project, f.context)).status, 'invalid');
});

// --- masked diff -------------------------------------------------------------

test('the masked diff shows paths and safe values, never secret values', async (t) => {
  const f = await fixture(t);
  const none = await approval.configurationDiff(f.project, f.context());
  assert.equal(none.available, false);
  await approval.approveLoadout(f.project, releaseInput(), f.context());
  const changed = loadoutConfig(ROTATED);
  changed.services['lo-api'].environment.NEW_FLAG = 'fixture-flag-value';
  delete changed.services['lo-api-replica'].environment.DB_PASSWORD;
  changed.services['lo-web'].ports[0].published = '8081';
  changed.services['lo-api'].command[1] = `--token=${ENV_SECRET}-2`;
  await f.setConfig(changed);
  f.state.secrets = { DB_PASSWORD: ROTATED };
  const diff = await approval.configurationDiff(f.project, f.context());
  assert.equal(diff.available, true);
  const byPath = Object.fromEntries(diff.changes.map((c) => [c.path, c]));
  assert.deepEqual(byPath['lo-api.environment.DB_PASSWORD'], { path: 'lo-api.environment.DB_PASSWORD', kind: 'value changed' });
  assert.deepEqual(byPath['lo-api.environment.NEW_FLAG'], { path: 'lo-api.environment.NEW_FLAG', kind: 'added' });
  assert.deepEqual(byPath['lo-api-replica.environment.DB_PASSWORD'], { path: 'lo-api-replica.environment.DB_PASSWORD', kind: 'removed' });
  assert.deepEqual(byPath['lo-web.ports[0].published'], { path: 'lo-web.ports[0].published', kind: 'changed', from: '8080', to: '8081' });
  assert.equal(byPath['lo-api.command[1]'].kind, 'value changed');
  const text = JSON.stringify(diff);
  for (const value of [SECRET, ROTATED, ENV_SECRET, 'fixture-flag-value']) assert.equal(text.includes(value), false);
});

test('diffConfigs reports type changes and list growth without values', () => {
  const changes = diffs.diffConfigs(
    { services: { a: { x: [1], y: { z: 1 } } }, top: 'same' },
    { services: { a: { x: [1, 2], y: 'flat' } }, top: 'same' },
  );
  assert.deepEqual(changes, [
    { path: 'a.x[1]', kind: 'added' },
    { path: 'a.y', kind: 'value changed' },
  ]);
});

test('the fingerprint key and the snapshot must be private files', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kissd-key-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const key = await diffs.fingerprintKey(dir);
  assert.equal(key.length, 32);
  assert.deepEqual(await diffs.fingerprintKey(dir), key, 'the key stays the same');
  assert.match(diffs.fingerprint(key, 'x'), /^\[masked:[a-f0-9]{8}\]$/);
  await fs.chmod(path.join(dir, diffs.KEY_FILE), 0o644);
  await assert.rejects(diffs.fingerprintKey(dir), /private/);

  await fs.mkdir(path.join(dir, '.kissd'), { mode: 0o700 });
  await fs.writeFile(path.join(dir, '.kissd', diffs.SNAPSHOT_FILE), JSON.stringify({ version: 1, config: {} }), { mode: 0o644 });
  await assert.rejects(diffs.readSnapshot(dir), /private/);
  await fs.chmod(path.join(dir, '.kissd', diffs.SNAPSHOT_FILE), 0o600);
  assert.deepEqual(await diffs.readSnapshot(dir), {});
  await fs.writeFile(path.join(dir, '.kissd', diffs.SNAPSHOT_FILE), 'not json');
  await assert.rejects(diffs.readSnapshot(dir), /not valid/);
  assert.deepEqual(await diffs.readEnvValues(path.join(dir, 'missing')), {});
});

// --- routes ------------------------------------------------------------------

test('approval routes need the elevated session and answer without values', async (t) => {
  const f = await fixture(t);
  const calls = [];
  const notes = [];
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.post('/session', (req, res) => {
    auth.issueSession(res);
    res.json({ ok: true });
  });
  app.post('/elevated', (req, res) => {
    auth.issueSession(res);
    auth.issueElevated(res);
    res.json({ ok: true });
  });
  const logs = [];
  const log = console.log;
  console.log = (line) => logs.push(line);
  t.after(() => (console.log = log));
  routes.registerGuardedRoutes(app, {
    requireAuth: auth.requireAuth,
    requireElevated: auth.requireElevated,
    overview: async () => [await approval.projectStatus(f.project, f.context)],
    diff: (name) => approval.configurationDiff(f.project, f.context()),
    accept: (name) => approval.acceptConfiguration(f.project, f.context()),
    approve: (name, input) => {
      calls.push([name, input]);
      return approval.approveLoadout(f.project, input, f.context());
    },
    notify: async (result, line) => {
      notes.push(line);
      throw Error('fixture ntfy down');
    },
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}`;
  const cookies = async (route) =>
    (await fetch(url + route, { method: 'POST' })).headers
      .getSetCookie()
      .map((c) => c.split(';')[0])
      .join('; ');
  const session = await cookies('/session');
  const elevated = await cookies('/elevated');
  const post = (route, cookie, body) =>
    fetch(url + route, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify(body || {}),
    });

  assert.equal((await fetch(`${url}/api/guarded`)).status, 401);
  const list = await fetch(`${url}/api/guarded`, { headers: { cookie: session } });
  assert.equal(list.status, 200);
  assert.equal((await list.json())[0].status, 'candidate');

  const body = { revision: REV, origin: ORIGIN, ciRun: CI, compatible: true };
  const denied = await post('/api/guarded/lo/approve', session, body);
  assert.equal(denied.status, 403);
  assert.equal((await denied.json()).needsElevation, true);
  assert.equal(calls.length, 0);
  assert.equal((await post('/api/guarded/lo/accept', session)).status, 403);
  assert.equal((await post('/api/guarded/..%2Fx/approve', elevated, body)).status, 409);

  const refused = await post('/api/guarded/lo/approve', elevated, { ...body, compatible: false });
  assert.equal(refused.status, 409);
  const approved = await post('/api/guarded/lo/approve', elevated, body);
  assert.equal(approved.status, 200);
  const answer = await approved.text();
  assert.equal(JSON.parse(answer).type, 'release');
  assert.deepEqual(notes, [`guarded approval: project=lo type=release revision=${REV.slice(0, 12)}`]);
  assert.ok(logs.includes(notes[0]));

  const accepted = await post('/api/guarded/lo/accept', elevated);
  assert.equal(accepted.status, 200);
  const diff = await fetch(`${url}/api/guarded/lo/diff`, { headers: { cookie: session } });
  assert.equal(diff.status, 200);
  const all = answer + (await accepted.text()) + (await diff.text());
  for (const value of [SECRET, ENV_SECRET]) assert.equal(all.includes(value), false);
  assert.equal(routes.approvalLine({ project: 'p', type: 'configuration' }), 'guarded approval: project=p type=configuration');
});
