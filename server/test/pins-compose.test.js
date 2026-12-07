import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// A project with kissd.pins.yml: every compose run adds it last, and the
// Compose page can neither list nor edit it.
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kissd-pins-compose-'));
process.env.DATA_DIR = path.join(root, 'data');
const log = path.join(root, 'calls.jsonl');
const composeFile = path.join(root, 'docker-compose.yml');
const pinsFile = path.join(root, 'kissd.pins.yml');
await fs.mkdir(path.join(root, 'bin'));
await fs.writeFile(composeFile, 'services:\n  api:\n    image: registry.test/api:latest\n');
await fs.writeFile(
  pinsFile,
  `services:\n  api:\n    image: registry.test/api@sha256:${'a'.repeat(64)}\n`,
  {
    mode: 0o600,
  },
);
await fs.writeFile(
  path.join(root, 'bin/docker'),
  `#!${process.execPath}\nimport fs from 'node:fs';\nfs.appendFileSync(${JSON.stringify(log)},JSON.stringify(process.argv.slice(2))+'\\n');\n`,
  { mode: 0o700 },
);
process.env.PATH = path.join(root, 'bin') + path.delimiter + process.env.PATH;
const { docker } = await import('../src/docker.js');
const compose = await import('../src/compose.js');
docker.listContainers = async () => [
  {
    Names: ['/fixture-api'],
    State: 'running',
    Labels: {
      'com.docker.compose.project': 'fixture',
      'com.docker.compose.project.working_dir': root,
      // Compose records the pins file in the labels after a run with it.
      'com.docker.compose.project.config_files': `${composeFile},${pinsFile}`,
      'com.docker.compose.service': 'api',
    },
  },
];
after(() => fs.rm(root, { recursive: true, force: true }));
const calls = async () =>
  (await fs.readFile(log, 'utf8').catch(() => ''))
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(JSON.parse);

test('the project lists the pins file apart from the compose files', async () => {
  const [project] = await compose.projects();
  assert.deepEqual(project.files, [composeFile]);
  assert.equal(project.pins, pinsFile);
  assert.equal(project.pinsError, null);
});

test('apply adds the pins file last', async () => {
  assert.equal(await compose.apply('fixture', () => {}), 0);
  const up = (await calls()).find((a) => a.includes('up'));
  assert.deepEqual(up, ['compose', '-p', 'fixture', '-f', composeFile, '-f', pinsFile, 'up', '-d']);
});

test('the Compose page cannot read or write the pins file', async () => {
  await assert.rejects(compose.read(pinsFile), /not a compose file/);
  await assert.rejects(compose.write(pinsFile, 'services: {}\n', 0), /not a compose file/);
});

test('a broken pins file stops every compose run', async () => {
  await fs.chmod(pinsFile, 0o666);
  const before = (await calls()).length;
  const [project] = await compose.projects();
  assert.equal(project.pins, null);
  assert.match(project.pinsError, /only its owner can write/);
  await assert.rejects(
    compose.apply('fixture', () => {}),
    /only its owner can write/,
  );
  assert.equal((await calls()).length, before);
  await fs.chmod(pinsFile, 0o600);
});
