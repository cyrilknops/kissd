import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  composeWrapper,
  hostPath,
  wrapCompose,
  ComposeWrapperError,
} from '../src/compose-command.js';

const WRAPPER = '/usr/local/bin/compose-with-secrets';

test('wrapper off: compose argv and options are returned unchanged', () => {
  const argv = ['docker', 'compose', '-p', 'demo', 'up', '-d'];
  const options = { cwd: '/srv/demo', env: { DOCKER_CONFIG: '/data/docker' } };
  for (const env of [{}, { KISSD_COMPOSE_WRAPPER: '' }]) {
    const r = wrapCompose(argv, options, { env });
    assert.equal(r.argv, argv);
    assert.equal(r.options, options);
  }
});

test('wrapper on: compose runs through nsenter and the wrapper on the host', () => {
  const r = wrapCompose(
    ['docker', 'compose', '-p', 'demo', 'pull'],
    { cwd: '/srv/demo', env: { A: '1' } },
    { env: { KISSD_COMPOSE_WRAPPER: WRAPPER }, pid: 4242 },
  );
  assert.deepEqual(r.argv, [
    'nsenter', '-t', '1', '-m', '-u', '-i', '-n', '-p', '--wd=/srv/demo', '--',
    WRAPPER, '--workdir', '/srv/demo', '--',
    'docker', 'compose', '-p', 'demo', 'pull',
  ]);
  assert.equal(r.options.cwd, '/srv/demo');
  assert.equal(r.options.env.A, '1');
});

test('wrapper on: DOCKER_CONFIG points at the container path as the host sees it', () => {
  const r = wrapCompose(
    ['docker', 'compose', 'ps'],
    { cwd: '/srv/demo', env: { DOCKER_CONFIG: '/data/docker' } },
    { env: { KISSD_COMPOSE_WRAPPER: WRAPPER }, pid: 77 },
  );
  assert.equal(r.options.env.DOCKER_CONFIG, '/proc/77/root/data/docker');
  assert.equal(hostPath('/data/docker', 77), '/proc/77/root/data/docker');
});

test('wrapper on: non-compose commands are not wrapped', () => {
  const argv = ['docker', 'pull', 'registry.example/app:1'];
  const r = wrapCompose(argv, { cwd: '/srv' }, { env: { KISSD_COMPOSE_WRAPPER: WRAPPER } });
  assert.equal(r.argv, argv);
});

test('unsafe wrapper values are rejected, never run', () => {
  for (const bad of [
    'relative/wrapper',
    '/usr/bin/with space',
    '/usr/bin/x;rm -rf /',
    '/usr/bin/$(id)',
    '/usr/bin/`id`',
    '/usr/../bin/x',
    '/usr/bin/x\n',
  ]) {
    assert.throws(() => composeWrapper({ KISSD_COMPOSE_WRAPPER: bad }), ComposeWrapperError, bad);
    assert.throws(
      () => wrapCompose(['docker', 'compose', 'up'], { cwd: '/srv' }, { env: { KISSD_COMPOSE_WRAPPER: bad } }),
      ComposeWrapperError,
    );
  }
  assert.equal(composeWrapper({ KISSD_COMPOSE_WRAPPER: WRAPPER }), WRAPPER);
});

test('wrapper on: a relative working directory is refused', () => {
  assert.throws(
    () => wrapCompose(['docker', 'compose', 'up'], { cwd: 'srv' }, { env: { KISSD_COMPOSE_WRAPPER: WRAPPER } }),
    ComposeWrapperError,
  );
});

// --- code paths ------------------------------------------------------------
// A fake `nsenter` on PATH records its argv, so each panel action can show
// that it went through the wrapper.

async function fakeNsenter(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kissd-wrap-'));
  const log = path.join(dir, 'calls');
  await fs.writeFile(
    path.join(dir, 'nsenter'),
    `#!${process.execPath}\nimport fs from 'node:fs';fs.appendFileSync(${JSON.stringify(log)},JSON.stringify({argv:process.argv.slice(2),cwd:process.cwd(),dockerConfig:process.env.DOCKER_CONFIG})+'\\n');`,
    { mode: 0o700 },
  );
  const saved = { PATH: process.env.PATH, W: process.env.KISSD_COMPOSE_WRAPPER };
  process.env.PATH = dir + path.delimiter + process.env.PATH;
  process.env.KISSD_COMPOSE_WRAPPER = WRAPPER;
  t.after(async () => {
    process.env.PATH = saved.PATH;
    if (saved.W === undefined) delete process.env.KISSD_COMPOSE_WRAPPER;
    else process.env.KISSD_COMPOSE_WRAPPER = saved.W;
    await fs.rm(dir, { recursive: true, force: true });
  });
  return {
    dir,
    calls: async () =>
      (await fs.readFile(log, 'utf8').catch(() => ''))
        .trim()
        .split('\n')
        .filter(Boolean)
        .map(JSON.parse),
  };
}

function assertWrapped(call, workdir) {
  const i = call.argv.indexOf(WRAPPER);
  assert.ok(i > 0, 'wrapper is in the nsenter argv');
  assert.deepEqual(call.argv.slice(i, i + 6), [WRAPPER, '--workdir', workdir, '--', 'docker', 'compose']);
  assert.ok(call.argv.includes(`--wd=${workdir}`));
  assert.match(call.dockerConfig, /^\/proc\/\d+\/root\//);
}

test('container update (docker.js) runs pull and up through the wrapper', async (t) => {
  const fake = await fakeNsenter(t);
  const { update } = await import('../src/docker.js');
  const out = [];
  const code = await update(
    { project: 'demo', files: [], service: 'web', workdir: fake.dir },
    (d) => out.push(d),
  );
  assert.equal(code, 0);
  const calls = await fake.calls();
  assert.equal(calls.length, 2);
  for (const c of calls) assertWrapped(c, fake.dir);
});

test('compose validation and streamed steps (compose.js) run through the wrapper', async (t) => {
  const fake = await fakeNsenter(t);
  const { runCompose, streamSteps } = await import('../src/compose.js');
  assert.equal((await runCompose(['compose', '-p', 'demo', 'config', '-q'], fake.dir)).code, 0);
  const code = await streamSteps(
    { project: 'demo', workdir: fake.dir, files: [] },
    [['compose', '-p', 'demo', 'up', '-d']],
    () => {},
  );
  assert.equal(code, 0);
  const calls = await fake.calls();
  assert.equal(calls.length, 2);
  for (const c of calls) assertWrapped(c, fake.dir);
});

test('guarded updates wrap compose commands only', async (t) => {
  await fakeNsenter(t);
  const { guardedRun } = await import('../src/compose.js');
  const seen = [];
  const run = guardedRun({ workdir: '/srv/demo' }, async (argv, options) => {
    seen.push({ argv, options });
    return { stdout: '' };
  });
  await run(['docker', 'compose', '-p', 'demo', 'ps', '-q']);
  await run(['docker', 'pull', 'registry.example/app:1']);
  assert.equal(seen[0].argv[0], 'nsenter');
  assert.ok(seen[0].argv.includes(WRAPPER));
  assert.deepEqual(seen[1].argv, ['docker', 'pull', 'registry.example/app:1']);
  assert.equal(seen[1].options.cwd, '/srv/demo');
});

test('an invalid wrapper refuses panel actions with a clear message', async (t) => {
  await fakeNsenter(t);
  process.env.KISSD_COMPOSE_WRAPPER = 'not-absolute';
  const { runCompose, streamSteps } = await import('../src/compose.js');
  const r = await runCompose(['compose', 'config', '-q'], '/srv/demo');
  assert.equal(r.code, 1);
  assert.match(r.out, /KISSD_COMPOSE_WRAPPER/);
  const out = [];
  assert.equal(
    await streamSteps({ project: 'demo', workdir: '/srv/demo', files: [] }, [['compose', 'up']], (d) => out.push(d)),
    1,
  );
  assert.match(out.join(''), /KISSD_COMPOSE_WRAPPER/);
});
