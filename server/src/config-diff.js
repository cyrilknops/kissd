// Masked snapshots of an approved compose configuration, and the diff against
// the current configuration.
//
// At each approval, kissd stores the effective configuration in
// <workdir>/.kissd/approved-config.json. Each value that can be a secret is
// replaced by an 8-character HMAC fingerprint before it goes to disk:
//   - each value under services.<name>.environment;
//   - each string that holds a value from Infisical or from the project .env.
// The HMAC key is random and stays in the data volume (mode 600). Without the
// key, a fingerprint of a short password cannot be guessed offline.
//
// The diff shows paths. It shows a value only when the value is not masked and
// is not under `environment`.
import fs from 'node:fs/promises';
import { constants as fsc } from 'node:fs';
import path from 'node:path';
import { createHmac, randomBytes } from 'node:crypto';
import { privateDir, atomic } from './guarded-updates.js';

export const SNAPSHOT_FILE = 'approved-config.json';
export const KEY_FILE = 'approval-fingerprint.key';
// Shorter values ("true", "8080") are too common: kissd masks them only when a
// whole string is equal to them.
const MIN_CONTAINED = 6;
const MASKED = /^\[masked:[a-f0-9]{8}\]$/;
const MAX_SNAPSHOT = 2 * 1024 * 1024;

function dataDir() {
  return process.env.DATA_DIR || '/data';
}

// Reads the HMAC key, or makes it on first use. Refuses a key file that is a
// link, has the wrong size or can be read by others.
export async function fingerprintKey(dir = dataDir()) {
  const file = path.join(dir, KEY_FILE);
  try {
    await fs.writeFile(file, randomBytes(32), { mode: 0o600, flag: 'wx' });
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
  }
  const handle = await fs.open(file, fsc.O_RDONLY | (fsc.O_NOFOLLOW ?? 0));
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.size !== 32 || st.mode & 0o077)
      throw Error('The approval fingerprint key must be a private 32-byte file');
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

export function fingerprint(key, value) {
  return `[masked:${createHmac('sha256', key).update(String(value)).digest('hex').slice(0, 8)}]`;
}

// The values that make a string secret. `.env` values count too: a value from
// .env can reach a command or a label through ${VAR}.
function secretValues(secrets, envValues) {
  return [
    ...new Set(
      [...Object.values(secrets || {}), ...Object.values(envValues || {})].filter(
        (v) => typeof v === 'string' && v.length > 0,
      ),
    ),
  ];
}

function holdsSecret(text, values) {
  return values.some((v) => text === v || (v.length >= MIN_CONTAINED && text.includes(v)));
}

// Returns a copy of the configuration with the secret values replaced.
export function maskConfig(config, { key, secrets = {}, envValues = {} }) {
  const values = secretValues(secrets, envValues);
  const walk = (v, trail) => {
    const underEnvironment = trail.length >= 4 && trail[0] === 'services' && trail[2] === 'environment';
    if (underEnvironment && v !== null && typeof v !== 'object') return fingerprint(key, v);
    if (typeof v === 'string') return holdsSecret(v, values) ? fingerprint(key, v) : v;
    if (Array.isArray(v)) return v.map((x, i) => walk(x, [...trail, i]));
    if (v && typeof v === 'object')
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, [...trail, k])]));
    return v;
  };
  return walk(config, []);
}

// Parses KEY=VALUE lines of a .env file. Only the values are used, to know
// which strings to mask. Nothing is returned to the browser.
export async function readEnvValues(workdir) {
  let text;
  try {
    const file = path.join(workdir, '.env');
    const st = await fs.lstat(file);
    if (!st.isFile() || st.isSymbolicLink() || st.size > 512 * 1024) return {};
    text = await fs.readFile(file, 'utf8');
  } catch {
    return {};
  }
  const out = {};
  for (const raw of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(raw);
    if (!m) continue;
    const q = /^(['"])(.*)\1$/.exec(m[2].trim());
    out[m[1]] = q ? q[2] : m[2].trim();
  }
  return out;
}

export async function writeSnapshot(workdir, masked) {
  const root = path.join(workdir, '.kissd');
  await privateDir(root);
  await atomic(
    path.join(root, SNAPSHOT_FILE),
    JSON.stringify({ version: 1, createdAt: new Date().toISOString(), config: masked }, null, 2) +
      '\n',
  );
}

// Returns the masked configuration, or null when there is no snapshot.
export async function readSnapshot(workdir) {
  const file = path.join(workdir, '.kissd', SNAPSHOT_FILE);
  let handle;
  try {
    handle = await fs.open(file, fsc.O_RDONLY | (fsc.O_NOFOLLOW ?? 0));
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw Error('Cannot read the approval snapshot');
  }
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.size > MAX_SNAPSHOT || st.mode & 0o077)
      throw Error('The approval snapshot must be a private regular file');
    const body = JSON.parse(await handle.readFile('utf8'));
    if (body?.version !== 1 || !body.config || typeof body.config !== 'object')
      throw Error('The approval snapshot is not valid');
    return body.config;
  } catch (e) {
    throw e instanceof SyntaxError ? Error('The approval snapshot is not valid') : e;
  } finally {
    await handle.close();
  }
}

function display(trail) {
  const parts = trail[0] === 'services' ? trail.slice(1) : trail;
  return parts.reduce(
    (out, p) => (typeof p === 'number' ? `${out}[${p}]` : out ? `${out}.${p}` : String(p)),
    '',
  );
}

const isLeaf = (v) => v === null || typeof v !== 'object';
const masked = (v) => typeof v === 'string' && MASKED.test(v);

// Lists the changes between two masked configurations. Values are given only
// for leaves that are not masked and not under `environment`.
export function diffConfigs(before, after) {
  const changes = [];
  const walk = (a, b, trail) => {
    if (a === undefined && b === undefined) return;
    if (a === undefined) return changes.push({ path: display(trail), kind: 'added' });
    if (b === undefined) return changes.push({ path: display(trail), kind: 'removed' });
    if (isLeaf(a) && isLeaf(b)) {
      if (a === b) return;
      const environment = trail[0] === 'services' && trail[2] === 'environment';
      if (environment || masked(a) || masked(b))
        return changes.push({ path: display(trail), kind: 'value changed' });
      return changes.push({ path: display(trail), kind: 'changed', from: a, to: b });
    }
    if (isLeaf(a) || isLeaf(b) || Array.isArray(a) !== Array.isArray(b))
      return changes.push({ path: display(trail), kind: 'value changed' });
    const keys = Array.isArray(a)
      ? [...Array(Math.max(a.length, b.length)).keys()]
      : [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
    for (const k of keys) walk(a[k], b[k], [...trail, k]);
  };
  walk(before, after, []);
  return changes;
}
