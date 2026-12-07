// Approval of guarded projects. The Settings page and the CLI helper
// (tools/approve-loadout-update.mjs) both use these functions, so the two paths
// do the same checks and write the same policy.
//
// Two kinds of approval:
//   - acceptConfiguration: any guarded project. Only configurationHash and
//     hashVersion change. Images, revision, checks and services stay.
//   - approveLoadout: Loadout projects. A full approval of a release, also for
//     a project that has no policy yet (the first policy).
//
// Each approval runs under the maintenance reservation and the update.lock of
// the project, so no update or other approval can run at the same time.
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  readPolicy,
  assertIdle,
  withMaintenance,
  privateDir,
  atomic,
  configurationHash,
  HASH_VERSION,
} from './guarded-updates.js';
import { buildLoadoutPolicy } from './loadout-policy.js';
import {
  fingerprintKey,
  maskConfig,
  readEnvValues,
  writeSnapshot,
  readSnapshot,
  diffConfigs,
} from './config-diff.js';
import { composeFileArgs } from './pins.js';

export const CI_RUN = /^https:\/\/github\.com\/iwg-it\/iwg\/actions\/runs\/\d+$/;
const PIN = /^.+@sha256:[a-f0-9]{64}$/;
const MAX_CHANGES = 500;

// A Loadout project has one compose file and the four Loadout services with the
// project name as prefix. The project that runs kissd never counts.
export function isLoadoutProject(project) {
  const p = project?.project || '';
  return (
    /^[a-z0-9][a-z0-9_-]{0,63}$/.test(p) &&
    !project.hasSelf &&
    project.files?.length === 1 &&
    ['-api', '-api-replica', '-web', '-postgres'].every((s) => project.services?.includes(p + s))
  );
}

// The public origin that the Loadout health checks use, as the default for the
// next approval.
export function loadoutOrigin(policy) {
  for (const check of policy?.health || []) {
    const last = check?.argv?.at?.(-1);
    if (typeof last === 'string' && last.startsWith('https://')) {
      try {
        return new URL(last).origin;
      } catch {}
    }
  }
  return null;
}

export function policyInfo(policy) {
  if (!policy) return null;
  return {
    services: policy.services,
    database: policy.database,
    approvedRevision: policy.approvedRevision,
    ciRun: policy.ciRun || null,
    tracksLatest: Boolean(policy.imageTags),
    hashVersion: policy.hashVersion ?? 1,
    origin: loadoutOrigin(policy),
  };
}

function composeConfigArgs(project) {
  return [
    'docker',
    'compose',
    '--project-directory',
    project.workdir,
    '-p',
    project.project,
    ...composeFileArgs(project),
    'config',
    '--format',
    'json',
  ];
}

export async function currentConfig(project, run) {
  try {
    return JSON.parse((await run(composeConfigArgs(project), { cwd: project.workdir })).stdout);
  } catch {
    throw Error('Cannot read the compose configuration of ' + project.project);
  }
}

// Maps the CLI helper arguments to the approval input. The Settings route maps
// its form fields to the same input (see guarded-routes.js).
export function helperInput(values) {
  const args = {};
  for (let i = 0; i < values.length; i++) {
    if (values[i] === '--backward-compatible') args.compatible = true;
    else if (values[i] === '--latest') args.latest = true;
    else if (['--project', '--revision', '--origin', '--ci-run'].includes(values[i]))
      args[values[i].slice(2)] = values[++i];
    else throw Error('Unknown argument');
  }
  return {
    project: args.project,
    input: {
      revision: args.revision || '',
      origin: args.origin || '',
      ciRun: args['ci-run'] || '',
      compatible: args.compatible === true,
      latest: args.latest === true,
    },
  };
}

function assertApprovable(project) {
  if (project.hasSelf) throw Error('The project that runs kissd cannot be a guarded project');
  if (project.files.length !== 1) throw Error('Guarded projects need exactly one compose file');
}

// Runs `work` with the maintenance reservation and the update.lock of the
// project. Refuses while an update runs, a recovery is pending or kissd
// maintenance is active.
async function withApprovalLock(project, work) {
  return withMaintenance(async () => {
    await assertIdle(project);
    const root = path.join(project.workdir, '.kissd');
    await privateDir(root);
    const lock = path.join(root, 'update.lock');
    const id = randomUUID();
    let handle;
    try {
      handle = await fs.open(lock, 'wx', 0o600);
      await handle.writeFile(JSON.stringify({ id, operation: 'approval' }));
    } catch (e) {
      if (e.code === 'EEXIST') throw Error('Another update or approval owns this project');
      throw e;
    } finally {
      await handle?.close();
    }
    try {
      return await work(id);
    } finally {
      await fs.rm(lock, { force: true });
    }
  });
}

// Keeps the previous policy, writes the new one atomically and validates it.
// When the new policy does not pass validation, the previous file comes back.
async function writePolicy(project, policy, id) {
  const target = path.join(project.workdir, 'kissd-update.json');
  let previous = null;
  try {
    const st = await fs.lstat(target);
    if (!st.isFile() || st.isSymbolicLink()) throw Error('Policy must be a regular file');
    previous = await fs.readFile(target);
    await fs.writeFile(path.join(project.workdir, '.kissd', `previous-policy-${id}.json`), previous, {
      mode: 0o600,
      flag: 'wx',
    });
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  await atomic(target, JSON.stringify(policy, null, 2) + '\n');
  try {
    if (!(await readPolicy(project))) throw Error('missing');
  } catch {
    if (previous) await atomic(target, previous);
    else await fs.rm(target, { force: true });
    throw Error('The new policy did not pass validation. The previous policy is kept.');
  }
}

async function snapshot(project, config, secrets, dataDir) {
  const key = await fingerprintKey(dataDir);
  const masked = maskConfig(config, { key, secrets, envValues: await readEnvValues(project.workdir) });
  await writeSnapshot(project.workdir, masked);
}

function result(type, project, policy) {
  return {
    ok: true,
    type,
    project: project.project,
    revision: policy.approvedRevision,
    services: policy.services,
    database: policy.database,
    ciRun: policy.ciRun || null,
    tracksLatest: Boolean(policy.imageTags),
  };
}

// Accepts the current configuration of a guarded project. Only the hash
// changes, so a release approval stays as it was.
export async function acceptConfiguration(project, { run, secrets = {}, dataDir } = {}) {
  assertApprovable(project);
  return withApprovalLock(project, async (id) => {
    const policy = await readPolicy(project);
    if (!policy) throw Error('This project has no guarded update policy');
    const config = await currentConfig(project, run);
    const next = {
      ...policy,
      hashVersion: HASH_VERSION,
      configurationHash: configurationHash(config, policy.services, {
        version: HASH_VERSION,
        secrets,
      }),
    };
    await writePolicy(project, next, id);
    await snapshot(project, config, secrets, dataDir);
    return result('configuration', project, next);
  });
}

// Approves a Loadout release. The same checks as the CLI helper had: the CI
// run URL, your statement about compatibility, pinned images and the revision
// label of each image.
export async function approveLoadout(project, input = {}, { run, secrets = {}, dataDir } = {}) {
  const { revision, origin, ciRun, compatible, latest } = input;
  if (compatible !== true)
    throw Error('Confirm that you checked the CI run and the database compatibility');
  if (!CI_RUN.test(String(ciRun || '')))
    throw Error('Give the CI run URL: https://github.com/iwg-it/iwg/actions/runs/<id>');
  if (!/^[a-f0-9]{40}$/.test(String(revision || '')))
    throw Error('The revision must be a full 40-character commit hash');
  if (!isLoadoutProject(project))
    throw Error('Choose an existing Loadout compose project with one compose file');
  return withApprovalLock(project, async (id) => {
    const config = await currentConfig(project, run);
    const policy = buildLoadoutPolicy({
      prefix: project.project,
      origin: String(origin || ''),
      revision,
      ciRun,
      config,
      latest: latest === true,
      secrets,
    });
    if (
      !project.services.includes(policy.database) ||
      policy.services.some((s) => !project.services.includes(s))
    )
      throw Error('Loadout services do not match this project');
    for (const name of policy.services) {
      const ref = config.services?.[name]?.image;
      if (!PIN.test(ref || '')) throw Error('Pin every application image by digest before approval');
      let image;
      try {
        image = JSON.parse((await run(['docker', 'image', 'inspect', ref])).stdout)[0];
      } catch {
        throw Error('Pull all approved images first');
      }
      if (image?.Config?.Labels?.['org.opencontainers.image.revision'] !== revision)
        throw Error('Pull and verify all approved images first: the revision label does not match');
    }
    await writePolicy(project, policy, id);
    await snapshot(project, config, secrets, dataDir);
    return result('release', project, policy);
  });
}

// The status of one project for the Settings page. `context` gives the run
// function and the Infisical values; it is called only for a project that has a
// policy, because only then a hash must be compared.
export async function projectStatus(project, context) {
  const base = { project: project.project, loadout: isLoadoutProject(project) };
  let policy;
  try {
    policy = await readPolicy(project);
  } catch {
    return { ...base, status: 'invalid', message: 'Update policy needs attention' };
  }
  if (!policy && !base.loadout) return null;
  try {
    await assertIdle(project);
  } catch (e) {
    return { ...base, status: 'busy', message: e.message, policy: policyInfo(policy) };
  }
  if (!policy) return { ...base, status: 'candidate', policy: null };
  const info = policyInfo(policy);
  try {
    const { run, secrets } = await context(project);
    const config = await currentConfig(project, run);
    const hash = configurationHash(config, policy.services, {
      version: policy.hashVersion ?? 1,
      secrets,
    });
    return {
      ...base,
      status: hash === policy.configurationHash ? 'approved' : 'changed',
      policy: info,
    };
  } catch (e) {
    return { ...base, status: 'error', message: e.message, policy: info };
  }
}

// The masked diff between the approval snapshot and the current configuration.
export async function configurationDiff(project, { run, secrets = {}, dataDir } = {}) {
  const before = await readSnapshot(project.workdir);
  const config = await currentConfig(project, run);
  if (!before) return { project: project.project, available: false, changes: [] };
  const key = await fingerprintKey(dataDir);
  const after = maskConfig(config, { key, secrets, envValues: await readEnvValues(project.workdir) });
  const changes = diffConfigs(before, after);
  return {
    project: project.project,
    available: true,
    truncated: changes.length > MAX_CHANGES,
    changes: changes.slice(0, MAX_CHANGES),
  };
}
