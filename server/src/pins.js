// The pins file: kissd.pins.yml next to a tracked compose file.
//
// A guarded project whose compose file is in git keeps `:latest` (or another
// tag) in that file. kissd writes the verified digest of each application image
// to kissd.pins.yml instead, and adds the file last to every compose run of the
// project. Compose merges files in order, so the pinned image wins. The tracked
// file never changes on the host, so `git pull` keeps working.
//
// Without a pins file, a project works as before.
import fs from 'node:fs/promises';
import path from 'node:path';
import { parse } from 'yaml';

export const PINS_FILE = 'kissd.pins.yml';
const MAX_BYTES = 64 * 1024;
const PIN = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]*@sha256:[a-f0-9]{64}$/;
const SERVICE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

export function isPinsFile(file) {
  return path.basename(file) === PINS_FILE;
}

// The compose files from the container labels, without the pins file. Compose
// records the pins file in the labels after a run with it.
export function withoutPins(files = []) {
  return files.filter((f) => !isPinsFile(f));
}

// Checks the content: only `services.<name>.image`, each a digest reference.
export function parsePins(content) {
  let doc;
  try {
    doc = parse(content);
  } catch {
    throw Error(`${PINS_FILE} is not valid YAML`);
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc))
    throw Error(`${PINS_FILE} must be a mapping`);
  if (Object.keys(doc).some((k) => k !== 'services'))
    throw Error(`${PINS_FILE} may only contain services`);
  const services = doc.services;
  if (!services || typeof services !== 'object' || Array.isArray(services))
    throw Error(`${PINS_FILE} must list services`);
  const refs = {};
  for (const [name, value] of Object.entries(services)) {
    if (!SERVICE.test(name)) throw Error(`${PINS_FILE} has an invalid service name`);
    if (
      !value ||
      typeof value !== 'object' ||
      Array.isArray(value) ||
      Object.keys(value).length !== 1 ||
      typeof value.image !== 'string' ||
      !PIN.test(value.image)
    )
      throw Error(`${PINS_FILE} may only set a digest image for ${name}`);
    refs[name] = value.image;
  }
  return refs;
}

// The path of a valid pins file in workdir, or null when there is none.
// Throws (fail closed) when the file exists but is not safe to use.
export async function pinsFor(workdir) {
  const file = path.join(workdir, PINS_FILE);
  let stat;
  try {
    stat = await fs.lstat(file);
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw Error(`Cannot read ${PINS_FILE}`);
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_BYTES || stat.mode & 0o022)
    throw Error(`${PINS_FILE} must be a regular file that only its owner can write`);
  parsePins(await fs.readFile(file, 'utf8'));
  return file;
}

// The project (or container compose info) with the label files cleaned and
// `pins` set. A broken pins file is kept as `pinsError`: listing still works,
// but composeFileArgs() refuses to run compose.
export async function withPins(info) {
  const files = withoutPins(info.files);
  try {
    return { ...info, files, pins: await pinsFor(info.workdir), pinsError: null };
  } catch (err) {
    return { ...info, files, pins: null, pinsError: err.message };
  }
}

// The -f arguments of a compose run: the tracked files, then the pins file.
export function composeFileArgs(info) {
  if (info.pinsError) throw Error(info.pinsError);
  const files = [...withoutPins(info.files || []), ...(info.pins ? [info.pins] : [])];
  return files.flatMap((f) => ['-f', f]);
}
