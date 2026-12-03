import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const source = await fs.readFile(new URL('../src/docker.js', import.meta.url), 'utf8');
async function execute(t, name, { wrapper = false } = {}) {
  const script = source.match(new RegExp('const ' + name + ' = `([\\s\\S]*?)`;'))?.[1];
  assert.ok(script);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kissd-self-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const log = path.join(dir, 'calls');
  const marker = path.join(dir, 'marker');
  await fs.writeFile(marker, 'pending');
  await fs.writeFile(
    path.join(dir, 'docker'),
    `#!${process.execPath}\nimport fs from 'node:fs';const a=process.argv.slice(2);fs.appendFileSync(${JSON.stringify(log)},JSON.stringify(a)+'\\n');if(a.includes('pull')&&!a.includes('--ignore-pull-failures'))process.exit(1);`,
    { mode: 0o700 },
  );
  let wrapperPath = '';
  if (wrapper) {
    wrapperPath = path.join(dir, 'wrapper');
    await fs.writeFile(
      wrapperPath,
      `#!${process.execPath}\nimport fs from 'node:fs';import {spawnSync} from 'node:child_process';const a=process.argv.slice(2);fs.appendFileSync(${JSON.stringify(log)},JSON.stringify(['WRAPPER',...a.slice(0,a.indexOf('--'))])+'\\n');const r=spawnSync(a[a.indexOf('--')+1],a.slice(a.indexOf('--')+2),{stdio:'inherit'});process.exit(r.status??1);`,
      { mode: 0o700 },
    );
  }
  let code = 0;
  try {
    await promisify(execFile)('sh', ['-c', script, 'sh', dir, dir, '', marker, wrapperPath, '-p', 'fixture'], {
      env: { ...process.env, PATH: dir + path.delimiter + process.env.PATH },
    });
  } catch (e) {
    code = e.code;
  }
  return {
    code,
    markerExists: await fs.stat(marker).then(
      () => true,
      () => false,
    ),
    calls: (await fs.readFile(log, 'utf8')).trim().split('\n').map(JSON.parse),
  };
}
test('a failed self-image pull never continues to compose up', async (t) => {
  const r = await execute(t, 'SELF_UPDATE_SH');
  assert.notEqual(r.code, 0);
  assert.equal(
    r.calls.some((a) => a.includes('up')),
    false,
  );
});
for (const name of ['SELF_UPDATE_SH', 'SELF_RESTART_SH'])
  test(name + ' clears its maintenance marker on exit', async (t) => {
    const r = await execute(t, name);
    assert.equal(r.markerExists, false);
  });

for (const name of ['SELF_UPDATE_SH', 'SELF_RESTART_SH'])
  test(name + ' runs every compose call through KISSD_COMPOSE_WRAPPER when it is given', async (t) => {
    const r = await execute(t, name, { wrapper: true });
    const docker = r.calls.filter((a) => a[0] !== 'WRAPPER');
    const wrapped = r.calls.filter((a) => a[0] === 'WRAPPER');
    assert.ok(docker.length > 0);
    assert.equal(wrapped.length, docker.length);
    for (const w of wrapped) assert.deepEqual(w.slice(1, 3), ['--workdir', w[2]]);
    for (const a of docker) assert.deepEqual(a.slice(0, 3), ['compose', '-p', 'fixture']);
    assert.equal(r.markerExists, false);
  });
test('a failed self-image pull through the wrapper never continues to compose up', async (t) => {
  const r = await execute(t, 'SELF_UPDATE_SH', { wrapper: true });
  assert.notEqual(r.code, 0);
  assert.equal(
    r.calls.some((a) => a[0] !== 'WRAPPER' && a.includes('up')),
    false,
  );
});
