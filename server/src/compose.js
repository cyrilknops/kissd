// Viewing and editing the compose files behind each project.
//
// Every path is checked against an allowlist rebuilt from Docker's own labels
// on each request, so only files that actually define a running project can be
// read or written. Nothing here accepts a caller-supplied path directly.
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  docker,
  composeInfo,
  updateSelfDetached,
  restartSelfDetached,
  SELF_NAME,
} from './docker.js';
import * as registry from './registry.js';
import { withPins, composeFileArgs } from './pins.js';
import * as settingsStore from './config.js';
import {
  MARKER,
  InfisicalError,
  readMarker,
  projectSecrets,
  maskStream,
  isComposeCommand,
} from './infisical.js';
import {
  readPolicy,
  policySummary,
  assertIdle,
  assertPlainAction,
  createGuardedUpdater,
  runCommand,
  withMaintenance,
} from './guarded-updates.js';
import {
  acceptConfiguration,
  approveLoadout,
  projectStatus,
  configurationDiff,
} from './guarded-approval.js';

const DATA_DIR = process.env.DATA_DIR || '/data';
const BACKUP_DIR = path.join(DATA_DIR, 'compose-backups');
const MAX_BYTES = 512 * 1024;

// Groups running containers into their compose projects.
export async function projects() {
  const raw = await docker.listContainers({ all: true });
  const map = new Map();

  for (const c of raw) {
    const info = composeInfo(c.Labels);
    if (!info) continue;
    if (!map.has(info.project)) {
      map.set(info.project, {
        project: info.project,
        workdir: info.workdir,
        files: [],
        services: new Set(),
        containers: 0,
        running: 0,
        // A project that contains kissd cannot be updated in-process: the run
        // would kill the request that started it.
        hasSelf: false,
      });
    }
    const entry = map.get(info.project);
    for (const f of info.files) if (!entry.files.includes(f)) entry.files.push(f);
    entry.services.add(info.service);
    entry.containers += 1;
    if (c.State === 'running') entry.running += 1;
    if ((c.Names || []).some((n) => n.replace(/^\//, '') === SELF_NAME)) entry.hasSelf = true;
  }

  // withPins() drops kissd.pins.yml from the label files and adds it as `pins`
  // when it exists, so every compose run puts it last.
  const result = await Promise.all(
    [...map.values()].map((e) =>
      withPins({ ...e, services: [...e.services].sort(), files: e.files.sort() }),
    ),
  );
  return (
    await Promise.all(
      result.map(async (p) => ({
        ...p,
        updatePolicy: await policySummary(p),
        ...(await infisicalSummary(p.workdir)),
      })),
    )
  ).sort((a, b) => a.project.localeCompare(b.project));
}

// What the Compose page shows about the Infisical marker. No values.
async function infisicalSummary(workdir) {
  try {
    const marker = await readMarker(workdir);
    if (!marker) return { infisical: null };
    const envFilePresent = await fs.access(path.join(workdir, '.env')).then(
      () => true,
      () => false,
    );
    return { infisical: { path: marker.path, env: marker.env, envFilePresent } };
  } catch (err) {
    return { infisical: null, infisicalError: err.message };
  }
}

// The secrets for one compose run of a project. A project without a marker
// gets an empty set. Throws (fail closed) when the marker is invalid or
// Infisical does not answer, so the caller runs no compose command.
export async function secretsFor(workdir) {
  return projectSecrets(workdir, settingsStore.load().infisical);
}

// kissd itself is updated by a detached run on the host, which does not get
// the values. Refuse a marker there instead of starting kissd without them.
async function refuseMarkerOnSelf(project) {
  if (await readMarker(project.workdir))
    throw new InfisicalError(
      `The project that runs kissd cannot use ${MARKER}. Remove the file from that project.`,
    );
}

// The set of files that may be touched, straight from the live labels.
async function allowedFiles() {
  const all = await projects();
  const set = new Map();
  for (const p of all) for (const f of p.files) set.set(f, p);
  return set;
}

async function resolveOrThrow(filePath) {
  const allowed = await allowedFiles();
  const project = allowed.get(filePath);
  if (!project) {
    throw new Error('That file is not a compose file of any project on this host');
  }
  return project;
}

export async function read(filePath) {
  const project = await resolveOrThrow(filePath);
  const stat = await fs.stat(filePath);
  if (stat.size > MAX_BYTES) throw new Error('File is too large to edit here');
  const content = await fs.readFile(filePath, 'utf8');
  return {
    path: filePath,
    project: project.project,
    workdir: project.workdir,
    content,
    // Used to detect edits made elsewhere between load and save.
    mtimeMs: stat.mtimeMs,
    writable: await fs.access(filePath, fs.constants.W_OK).then(
      () => true,
      () => false,
    ),
  };
}

function runCompose(args, cwd, extraEnv) {
  return new Promise((resolve) => {
    let out = '';
    const child = spawn('docker', args, { cwd, env: registry.env(extraEnv) });
    child.stdout.on('data', (d) => {
      out += d.toString();
    });
    child.stderr.on('data', (d) => {
      out += d.toString();
    });
    child.on('error', (err) => resolve({ code: 1, out: err.message }));
    child.on('close', (code) => resolve({ code: code ?? 1, out }));
  });
}

// The pins file comes last, so its digests override the tracked image tags.
function composeArgs(project, sub, extra = []) {
  return ['compose', '-p', project.project, ...composeFileArgs(project), sub, ...extra];
}

async function backup(project, filePath, content) {
  const dir = path.join(BACKUP_DIR, project.project);
  await fs.mkdir(dir, { recursive: true });
  // Timestamp comes from the file write itself, not the clock name, so
  // repeated saves in the same second don't collide.
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const target = path.join(dir, `${stamp}--${path.basename(filePath)}`);
  await fs.writeFile(target, content, { mode: 0o600 });
  return target;
}

// Writes the file, validates it with `docker compose config`, and rolls back
// automatically if the result does not parse.
export async function write(filePath, content, expectedMtimeMs) {
  const project = await resolveOrThrow(filePath);
  await assertIdle(project);
  if (typeof content !== 'string') throw new Error('Content must be a string');
  if (Buffer.byteLength(content) > MAX_BYTES) throw new Error('Content is too large');

  const stat = await fs.stat(filePath);
  if (expectedMtimeMs && Math.abs(stat.mtimeMs - expectedMtimeMs) > 1) {
    throw new Error('The file changed on disk since you opened it — reload before saving');
  }

  const previous = await fs.readFile(filePath, 'utf8');
  if (previous === content) {
    return { saved: false, unchanged: true, project: project.project };
  }

  // Before the file changes: a project with a marker needs its values to
  // validate ${VAR} references, and fails closed without them.
  const secrets = await secretsFor(project.workdir);
  const backupPath = await backup(project, filePath, previous);
  await fs.writeFile(filePath, content, 'utf8');

  const check = await runCompose(
    composeArgs(project, 'config', ['-q']),
    project.workdir,
    secrets.env,
  );
  if (check.code !== 0) {
    await fs.writeFile(filePath, previous, 'utf8');
    return {
      saved: false,
      valid: false,
      error: secrets.mask(check.out.trim()).slice(0, 2000) || 'compose config failed',
      rolledBack: true,
      project: project.project,
    };
  }

  const after = await fs.stat(filePath);
  return {
    saved: true,
    valid: true,
    backup: backupPath,
    mtimeMs: after.mtimeMs,
    project: project.project,
  };
}

async function findProject(projectName) {
  const all = await projects();
  const project = all.find((p) => p.project === projectName);
  if (!project) throw new Error(`Unknown project: ${projectName}`);
  return project;
}

// Runs compose steps in order, streaming their combined output, and stops at
// the first one that fails. Resolves with the final exit code.
export function streamSteps(project, steps, onData, secrets = { env: {}, mask: String }) {
  return new Promise((resolve) => {
    const out = maskStream(onData, secrets.mask);
    const runStep = (idx) => {
      if (idx >= steps.length) return resolve(0);
      const args = steps[idx];
      onData(`$ docker ${args.join(' ')}\n\n`);
      const child = spawn('docker', args, {
        cwd: project.workdir,
        env: registry.env(secrets.env),
      });
      child.stdout.on('data', (d) => out.write(d.toString()));
      child.stderr.on('data', (d) => out.write(d.toString()));
      child.on('error', (err) => {
        out.flush();
        onData(`\nfailed to run docker: ${secrets.mask(err.message)}\n`);
        resolve(1);
      });
      child.on('close', (code) => {
        out.flush();
        if (code !== 0) return resolve(code ?? 1);
        runStep(idx + 1);
      });
    };
    runStep(0);
  });
}

// Streams `docker compose up -d` for the whole project.
export async function apply(projectName, onData) {
  const project = await findProject(projectName);
  return withMaintenance(async () => {
    await assertPlainAction(project);
    if (project.hasSelf) await ensureNoGuardedRuns();
    const secrets = await secretsFor(project.workdir);
    return streamSteps(project, [composeArgs(project, 'up', ['-d'])], onData, secrets);
  });
}

// Returned instead of an exit code when the run was handed to the host. There
// is no status to wait for, so the caller must not claim the update finished.
export const DETACHED = 'detached';

// The run function and the Infisical values for the guarded work of one
// project. Only `docker compose` commands get the values.
export async function guardedRunner(project) {
  const secrets = await secretsFor(project.workdir);
  const run = (argv, options = {}) =>
    runCommand(argv, {
      ...options,
      cwd: options.cwd ?? project.workdir,
      env: registry.env(isComposeCommand(argv) ? secrets.env : undefined),
    });
  return { run, secrets: secrets.env, mask: secrets.mask };
}

// --- guarded approval (Settings page) ---------------------------------------

export async function guardedOverview() {
  const list = await projects();
  const rows = await Promise.all(
    list.filter((p) => !p.hasSelf).map((p) => projectStatus(p, guardedRunner)),
  );
  return rows.filter(Boolean);
}

async function guardedProject(projectName) {
  const project = await findProject(projectName);
  if (project.hasSelf) throw new Error('The project that runs kissd cannot be a guarded project');
  return project;
}

// Errors can hold compose output. Mask the Infisical values in them.
async function withGuardedContext(projectName, work) {
  const project = await guardedProject(projectName);
  const context = await guardedRunner(project);
  try {
    return await work(project, context);
  } catch (err) {
    throw new Error(context.mask(err.message));
  }
}

export function guardedDiff(projectName) {
  return withGuardedContext(projectName, (project, context) => configurationDiff(project, context));
}

export function acceptGuardedConfiguration(projectName) {
  return withGuardedContext(projectName, (project, context) =>
    acceptConfiguration(project, context),
  );
}

export function approveGuardedRelease(projectName, input) {
  return withGuardedContext(projectName, (project, context) =>
    approveLoadout(project, input, context),
  );
}

// Pulls every image in the project, then recreates the services whose image
// actually changed. Pull failures stop before any service is recreated.
export async function update(projectName, onData) {
  const project = await findProject(projectName);
  const policy = await readPolicy(project);
  if (policy) {
    // Only compose commands get the values; policy checks do not.
    const { run, secrets, mask } = await guardedRunner(project);
    const updater = createGuardedUpdater({
      run,
      secrets,
      inspect: async (service, p) => {
        const ids = (
          await run(['docker', ...composeArgs(p, 'ps', ['--all', '-q', service])])
        ).stdout
          .trim()
          .split('\n')
          .filter(Boolean);
        if (ids.length !== 1) throw Error('Guarded services must have exactly one container each');
        return docker.getContainer(ids[0]).inspect();
      },
    });
    return updater.update(project, policy, (line) => onData(mask(line)));
  }
  return withMaintenance(async () => {
    await assertIdle(project);

    if (project.hasSelf) {
      await refuseMarkerOnSelf(project);
      await ensureNoGuardedRuns();
      onData(`This project runs kissd itself (${SELF_NAME}).\n`);
      onData('Handing the compose run to the host so it survives this container being replaced.\n');
      onData('The panel will drop out for a few seconds — reload once it returns.\n');
      await updateSelfDetached(project);
      return DETACHED;
    }

    const secrets = await secretsFor(project.workdir);
    return streamSteps(
      project,
      [composeArgs(project, 'pull'), composeArgs(project, 'up', ['-d'])],
      onData,
      secrets,
    );
  });
}

// Stops and starts every container in the project, and nothing more: no pull,
// no recreate, no teardown. Containers keep their identity, so a compose file
// edited since they were created is *not* picked up — that is what Update and
// Save & apply are for.
export async function restart(projectName, onData) {
  const project = await findProject(projectName);
  return withMaintenance(async () => {
    await assertPlainAction(project);

    if (project.hasSelf) {
      await refuseMarkerOnSelf(project);
      await ensureNoGuardedRuns();
      onData(`This project runs kissd itself (${SELF_NAME}).\n`);
      onData('Handing the compose run to the host so it survives kissd restarting.\n');
      onData('The panel will drop out for a few seconds — reload once it returns.\n');
      await restartSelfDetached(project);
      return DETACHED;
    }

    const secrets = await secretsFor(project.workdir);
    return streamSteps(project, [composeArgs(project, 'restart')], onData, secrets);
  });
}

export async function backups(projectName) {
  const dir = path.join(BACKUP_DIR, projectName);
  try {
    const names = await fs.readdir(dir);
    const out = await Promise.all(
      names.map(async (n) => {
        const st = await fs.stat(path.join(dir, n));
        return { name: n, size: st.size, at: st.mtimeMs };
      }),
    );
    return out.sort((a, b) => b.at - a.at).slice(0, 20);
  } catch {
    return [];
  }
}

export async function readBackup(projectName, name) {
  // basename() keeps a crafted name from climbing out of the backup directory.
  const safe = path.basename(name);
  const file = path.join(BACKUP_DIR, projectName, safe);
  return fs.readFile(file, 'utf8');
}

// Shared by container actions and maintenance so other controls cannot interrupt a guarded run.
export async function ensureProjectIdle(projectName) {
  return assertIdle(await findProject(projectName));
}
export async function ensurePlainAction(projectName) {
  return assertPlainAction(await findProject(projectName));
}
export async function ensureNoGuardedRuns() {
  for (const p of await projects()) await assertIdle(p);
}
