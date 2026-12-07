import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  PINS_FILE,
  parsePins,
  pinsFor,
  withPins,
  withoutPins,
  composeFileArgs,
} from '../src/pins.js';

const digest = (c) => `registry.test/api@sha256:${c.repeat(64)}`;
const valid = `services:\n  api:\n    image: ${digest('a')}\n  web:\n    image: ${digest('b')}\n`;

async function workdir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kissd-pins-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

test('parsePins returns the digest of each service', () => {
  assert.deepEqual(parsePins(valid), { api: digest('a'), web: digest('b') });
});

test('parsePins refuses anything except digest images', () => {
  for (const content of [
    'services: [',
    '- api',
    'services: {}\nvolumes: {}\n',
    'services:\n  api:\n    image: registry.test/api:latest\n',
    `services:\n  api:\n    image: ${digest('a')}\n    environment: { A: b }\n`,
    `services:\n  api:\n    image: ${digest('a')}\n    command: sh\n`,
    `services:\n  "../api":\n    image: ${digest('a')}\n`,
    'services:\n  api: null\n',
    'services: null\n',
  ])
    assert.throws(() => parsePins(content), /kissd\.pins\.yml/, content);
});

test('pinsFor returns null without a pins file', async (t) => {
  assert.equal(await pinsFor(await workdir(t)), null);
});

test('pinsFor returns the path of a valid pins file', async (t) => {
  const dir = await workdir(t);
  await fs.writeFile(path.join(dir, PINS_FILE), valid, { mode: 0o600 });
  assert.equal(await pinsFor(dir), path.join(dir, PINS_FILE));
});

test('pinsFor refuses a pins file that others can write', async (t) => {
  const dir = await workdir(t);
  const file = path.join(dir, PINS_FILE);
  await fs.writeFile(file, valid);
  await fs.chmod(file, 0o666);
  await assert.rejects(pinsFor(dir), /only its owner can write/);
});

test('pinsFor refuses a symlink, a directory and a large file', async (t) => {
  const dir = await workdir(t);
  const file = path.join(dir, PINS_FILE);
  const target = path.join(dir, 'other.yml');
  await fs.writeFile(target, valid, { mode: 0o600 });
  await fs.symlink(target, file);
  await assert.rejects(pinsFor(dir), /regular file/);
  await fs.rm(file);
  await fs.mkdir(file);
  await assert.rejects(pinsFor(dir), /regular file/);
  await fs.rmdir(file);
  await fs.writeFile(file, valid + '#'.repeat(70 * 1024), { mode: 0o600 });
  await assert.rejects(pinsFor(dir), /regular file/);
});

test('pinsFor refuses invalid content', async (t) => {
  const dir = await workdir(t);
  await fs.writeFile(path.join(dir, PINS_FILE), 'services:\n  api:\n    image: api:latest\n', {
    mode: 0o600,
  });
  await assert.rejects(pinsFor(dir), /digest image/);
});

test('withPins removes the pins file from the label files and keeps errors', async (t) => {
  const dir = await workdir(t);
  const compose = path.join(dir, 'docker-compose.yml');
  const pins = path.join(dir, PINS_FILE);
  await fs.writeFile(pins, valid, { mode: 0o600 });
  const info = await withPins({ project: 'p', workdir: dir, files: [compose, pins] });
  assert.deepEqual(info.files, [compose]);
  assert.equal(info.pins, pins);
  assert.equal(info.pinsError, null);
  await fs.writeFile(pins, 'services: [');
  const broken = await withPins({ project: 'p', workdir: dir, files: [compose] });
  assert.equal(broken.pins, null);
  assert.match(broken.pinsError, /not valid YAML/);
  assert.throws(() => composeFileArgs(broken), /not valid YAML/);
});

test('composeFileArgs puts the pins file last', () => {
  assert.deepEqual(
    composeFileArgs({
      files: ['/p/a.yml', '/p/kissd.pins.yml', '/p/b.yml'],
      pins: '/p/kissd.pins.yml',
    }),
    ['-f', '/p/a.yml', '-f', '/p/b.yml', '-f', '/p/kissd.pins.yml'],
  );
  assert.deepEqual(composeFileArgs({ files: ['/p/a.yml'] }), ['-f', '/p/a.yml']);
  assert.deepEqual(withoutPins(['/p/a.yml', '/q/kissd.pins.yml']), ['/p/a.yml']);
});
