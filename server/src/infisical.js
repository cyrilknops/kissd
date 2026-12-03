// Infisical secrets for compose runs.
//
// A project opts in with a `.infisical` marker file next to its compose file.
// For each compose run of such a project, kissd logs in to Infisical with the
// machine identity from the Settings page, reads one folder, and gives the
// values to `docker compose` in its environment. The compose file reads them
// with ${VAR}. Values stay in memory for one run only. kissd writes no value to
// disk or to the log, and it masks the values in the output for the browser.
//
// Fail closed: when a project has a marker and kissd cannot get its secrets,
// the caller must not run compose.
import fs from 'node:fs/promises';
import { constants as fsc } from 'node:fs';
import path from 'node:path';

export const MARKER = '.infisical';
export const MASK = '••••';
// Shorter values ("true", "8080", "prod") are too common to mask safely and
// would make the output unreadable.
export const MIN_MASK_LENGTH = 6;
export const TIMEOUT_MS = 10000;
const MAX_MARKER_BYTES = 4096;

const SAFE_ID = /^[A-Za-z0-9._-]{1,128}$/;
const SAFE_ENV = /^[A-Za-z0-9_-]{1,64}$/;
const SAFE_PATH = /^\/(?:[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*)?$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MARKER_KEYS = new Set(['INFISICAL_PATH', 'INFISICAL_ENV']);

export const DEFAULT_SETTINGS = {
  domain: 'https://secrets.iwg-it.com',
  projectId: '',
  environment: 'prod',
  clientId: '',
  clientSecret: '',
};

// Messages never contain a secret value, the client secret or a response body.
export class InfisicalError extends Error {
  constructor(message) {
    super(message);
    this.name = 'InfisicalError';
  }
}

function validPath(p) {
  return SAFE_PATH.test(p) && !p.split('/').some((part) => part === '..' || part === '.');
}

// --- settings --------------------------------------------------------------

function normalizeDomain(raw) {
  const value = String(raw ?? '').trim();
  if (!value) return '';
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new InfisicalError('Infisical domain must be a full https:// URL');
  }
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.pathname !== '/' && url.pathname !== '')
  ) {
    throw new InfisicalError('Infisical domain must be https://<host> without a path, query or login');
  }
  return url.origin;
}

// Returns a clean copy with only the known fields. Throws on unsafe values.
export function validateSettings(raw = {}) {
  const out = {
    domain: normalizeDomain(raw.domain),
    projectId: String(raw.projectId ?? '').trim(),
    environment: String(raw.environment ?? '').trim() || DEFAULT_SETTINGS.environment,
    clientId: String(raw.clientId ?? '').trim(),
    clientSecret: String(raw.clientSecret ?? ''),
  };
  if (out.projectId && !SAFE_ID.test(out.projectId))
    throw new InfisicalError('Infisical project ID contains characters that are not allowed');
  if (!SAFE_ENV.test(out.environment))
    throw new InfisicalError('Infisical environment contains characters that are not allowed');
  if (out.clientId && !SAFE_ID.test(out.clientId))
    throw new InfisicalError('Infisical client ID contains characters that are not allowed');
  if (out.clientSecret.length > 1024 || /[\r\n\0]/.test(out.clientSecret))
    throw new InfisicalError('Infisical client secret is not valid');
  return out;
}

export function isConfigured(s) {
  return Boolean(s?.domain && s?.projectId && s?.environment && s?.clientId && s?.clientSecret);
}

// --- marker ----------------------------------------------------------------

function unquote(v) {
  const m = /^(['"])(.*)\1$/.exec(v);
  return m ? m[2] : v;
}

// Parses the marker text. `workdir` gives the default folder.
export function parseMarker(text, workdir) {
  const values = {};
  const lines = String(text).split(/\r?\n/);
  lines.forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    const eq = line.indexOf('=');
    const key = eq > 0 ? line.slice(0, eq).trim() : '';
    if (!MARKER_KEYS.has(key))
      throw new InfisicalError(`${MARKER} line ${i + 1}: use only INFISICAL_PATH or INFISICAL_ENV`);
    if (Object.hasOwn(values, key)) throw new InfisicalError(`${MARKER}: ${key} is set twice`);
    values[key] = unquote(line.slice(eq + 1).trim());
  });

  const secretPath = values.INFISICAL_PATH ?? `/${path.basename(workdir)}`;
  if (!validPath(secretPath))
    throw new InfisicalError(
      `${MARKER}: the folder must start with / and contain only letters, digits, . _ - and /`,
    );
  const env = values.INFISICAL_ENV ?? null;
  if (env !== null && !SAFE_ENV.test(env))
    throw new InfisicalError(`${MARKER}: INFISICAL_ENV contains characters that are not allowed`);
  return { path: secretPath, env };
}

// Returns null when the project has no marker (plain compose, as before).
// Throws when the marker exists but is not safe or not valid.
export async function readMarker(workdir) {
  if (!workdir || !path.isAbsolute(workdir)) return null;
  const file = path.join(workdir, MARKER);
  let handle;
  try {
    // O_NOFOLLOW: a symlink fails here instead of being followed.
    handle = await fs.open(file, fsc.O_RDONLY | (fsc.O_NOFOLLOW ?? 0));
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    if (e.code === 'ELOOP') throw new InfisicalError(`${MARKER} must be a regular file, not a link`);
    throw new InfisicalError(`Cannot read ${MARKER}`);
  }
  try {
    const st = await handle.stat();
    if (!st.isFile()) throw new InfisicalError(`${MARKER} must be a regular file`);
    if (st.size >= MAX_MARKER_BYTES) throw new InfisicalError(`${MARKER} must be smaller than 4 KB`);
    return parseMarker(await handle.readFile('utf8'), workdir);
  } finally {
    await handle.close();
  }
}

// --- client ----------------------------------------------------------------

async function request(fetchImpl, url, init, what) {
  let res;
  try {
    res = await fetchImpl(url, {
      ...init,
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    const timeout = e?.name === 'TimeoutError' || e?.name === 'AbortError';
    throw new InfisicalError(
      `${what} failed: ${timeout ? `no answer in ${TIMEOUT_MS / 1000} s` : 'cannot reach Infisical'}`,
    );
  }
  if (!res.ok) throw new InfisicalError(`${what} failed: HTTP ${res.status}`);
  try {
    return await res.json();
  } catch {
    throw new InfisicalError(`${what} failed: the answer is not valid JSON`);
  }
}

async function login(s, fetchImpl) {
  const body = await request(
    fetchImpl,
    `${s.domain}/api/v1/auth/universal-auth/login`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ clientId: s.clientId, clientSecret: s.clientSecret }),
    },
    'Infisical login',
  );
  if (typeof body?.accessToken !== 'string' || !body.accessToken)
    throw new InfisicalError('Infisical login failed: no access token in the answer');
  return body.accessToken;
}

function addSecrets(target, list, counts) {
  for (const item of Array.isArray(list) ? list : []) {
    const key = item?.secretKey;
    const value = item?.secretValue;
    if (typeof key !== 'string' || !ENV_NAME.test(key) || typeof value !== 'string' || value.includes('\0')) {
      counts.skipped += 1;
      continue;
    }
    target[key] = value;
  }
}

async function readFolder(s, secretPath, env, token, fetchImpl) {
  const query = new URLSearchParams({
    workspaceId: s.projectId,
    environment: env,
    secretPath,
    expandSecretReferences: 'false',
    include_imports: 'true',
  });
  const body = await request(
    fetchImpl,
    `${s.domain}/api/v3/secrets/raw?${query}`,
    { method: 'GET', headers: { authorization: `Bearer ${token}`, accept: 'application/json' } },
    `Infisical read of ${secretPath}`,
  );
  if (!body || !Array.isArray(body.secrets))
    throw new InfisicalError(`Infisical read of ${secretPath} failed: unexpected answer`);
  const values = Object.create(null);
  const counts = { skipped: 0 };
  // Imports first, in the listed sequence. Secrets in the folder itself win.
  for (const imp of Array.isArray(body.imports) ? body.imports : []) addSecrets(values, imp?.secrets, counts);
  addSecrets(values, body.secrets, counts);
  return { values: { ...values }, skipped: counts.skipped };
}

// Logs in and reads one folder. Fresh for each call: no cache.
export async function fetchSecrets(settings, marker, { fetchImpl = globalThis.fetch } = {}) {
  if (!isConfigured(settings))
    throw new InfisicalError(
      'This project has a .infisical file, but Infisical is not set up in Settings. No compose command was run.',
    );
  const env = marker.env || settings.environment;
  const token = await login(settings, fetchImpl);
  return readFolder(settings, marker.path, env, token, fetchImpl);
}

// For the Settings page: count the keys in the root folder. No names, no values.
export async function testConnection(settings, { fetchImpl = globalThis.fetch } = {}) {
  if (!isConfigured(settings))
    throw new InfisicalError('Fill in the domain, project ID, environment, client ID and client secret');
  const token = await login(settings, fetchImpl);
  const { values } = await readFolder(settings, '/', settings.environment, token, fetchImpl);
  return { count: Object.keys(values).length };
}

// --- masking ---------------------------------------------------------------

export function createMasker(values) {
  const secrets = [
    ...new Set(Object.values(values || {}).filter((v) => typeof v === 'string' && v.length >= MIN_MASK_LENGTH)),
  ].sort((a, b) => b.length - a.length);
  const mask = (text) => {
    let out = String(text);
    for (const s of secrets) if (out.includes(s)) out = out.split(s).join(MASK);
    return out;
  };
  mask.secrets = secrets;
  return mask;
}

// Wraps a chunk callback. A value can be split over two chunks, so the end of a
// chunk that can be the start of a value waits for the next chunk or flush().
export function maskStream(onData, mask) {
  const secrets = mask.secrets || [];
  let pending = '';
  const held = (text) => {
    let keep = 0;
    for (const s of secrets) {
      for (let k = Math.min(s.length - 1, text.length); k > keep; k--) {
        if (s.startsWith(text.slice(-k))) {
          keep = k;
          break;
        }
      }
    }
    return keep;
  };
  return {
    write(chunk) {
      const text = mask(pending + String(chunk));
      const keep = held(text);
      pending = keep ? text.slice(-keep) : '';
      const out = keep ? text.slice(0, -keep) : text;
      if (out) onData(out);
    },
    flush() {
      if (pending) onData(mask(pending));
      pending = '';
    },
  };
}

// --- per project -----------------------------------------------------------

const NONE = Object.freeze({ env: {}, mask: (t) => String(t), marker: null });

// Resolves the secrets for one compose run of the project in `workdir`.
// Returns { env: {}, mask: identity, marker: null } for a project without a marker.
export async function projectSecrets(workdir, settings, options = {}) {
  const marker = await readMarker(workdir);
  if (!marker) return NONE;
  const { values } = await fetchSecrets(settings, marker, options);
  return { env: values, mask: createMasker(values), marker };
}

// Only `docker compose ...` gets the values, not other commands such as the
// health checks of a guarded update.
export function isComposeCommand(argv) {
  return Array.isArray(argv) && argv[0] === 'docker' && argv[1] === 'compose';
}
