// Optional host-side wrapper around every `docker compose` the panel runs.
//
// Some hosts do not keep secrets in a `.env` file next to the compose file.
// They inject them at deploy time instead, for example with
// `infisical run -- docker compose up -d`. A plain `docker compose up` from the
// panel would then recreate the containers with empty variables. With
// KISSD_COMPOSE_WRAPPER set, kissd runs each compose command through that
// wrapper on the host:
//
//   <wrapper> --workdir <project dir> -- docker compose <args...>
//
// The wrapper runs in the host's namespaces (via nsenter into PID 1), so its
// credentials stay on the host and never enter this container. It must keep
// the environment it receives (DOCKER_CONFIG for registry logins) and pass the
// exit code and output of the command through.
//
// The path comes only from the environment, never from Settings or the API:
// whatever it names runs as root on the host.

const NSENTER = ['-t', '1', '-m', '-u', '-i', '-n', '-p'];
// Absolute path, no whitespace and no shell metacharacters.
const SAFE_PATH = /^\/[A-Za-z0-9._@+/-]+$/;

export class ComposeWrapperError extends Error {}

// The configured wrapper, null when the feature is off. Throws when the value
// is set but unsafe: compose actions are refused rather than silently run
// without the secrets the operator asked for.
export function composeWrapper(env = process.env) {
  const raw = env.KISSD_COMPOSE_WRAPPER;
  if (raw === undefined || raw === '') return null;
  if (!SAFE_PATH.test(raw) || raw.split('/').includes('..')) {
    throw new ComposeWrapperError(
      'KISSD_COMPOSE_WRAPPER must be an absolute path without spaces or shell characters. ' +
        'Compose actions are refused until it is fixed.',
    );
  }
  return raw;
}

// The host-side view of a path inside this container. The container runs with
// pid: host, so process.pid is the host PID and /proc/<pid>/root is this
// container's root filesystem as the host sees it.
export function hostPath(containerPath, pid = process.pid) {
  return `/proc/${pid}/root${containerPath}`;
}

function isCompose(argv) {
  return argv[0] === 'docker' && argv[1] === 'compose';
}

// Takes a full argv (['docker', 'compose', ...]) plus spawn options and
// returns what to spawn. Non-compose commands and the feature switched off
// return the input unchanged.
export function wrapCompose(argv, options = {}, { env = process.env, pid = process.pid } = {}) {
  if (!isCompose(argv)) return { argv, options };
  const wrapper = composeWrapper(env);
  if (!wrapper) return { argv, options };
  const workdir = options.cwd;
  if (!workdir || !workdir.startsWith('/')) {
    throw new ComposeWrapperError('A compose run through KISSD_COMPOSE_WRAPPER needs an absolute working directory');
  }
  const childEnv = { ...(options.env || process.env) };
  if (childEnv.DOCKER_CONFIG && childEnv.DOCKER_CONFIG.startsWith('/')) {
    childEnv.DOCKER_CONFIG = hostPath(childEnv.DOCKER_CONFIG, pid);
  }
  return {
    argv: [
      'nsenter',
      ...NSENTER,
      `--wd=${workdir}`,
      '--',
      wrapper,
      '--workdir',
      workdir,
      '--',
      ...argv,
    ],
    options: { ...options, env: childEnv },
  };
}

// Logged once at start-up so a bad value shows in `docker logs`, not only when
// someone presses a button.
try {
  composeWrapper();
} catch (error) {
  console.error(`[kissd] ${error.message}`);
}
