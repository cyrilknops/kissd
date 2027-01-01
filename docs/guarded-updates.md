# Guarded project updates

A project can opt into an owner-managed `kissd-update.json` in its Compose working
directory. The file must be a regular file without group/world write permission.
Malformed policies fail closed. Projects without a policy keep their normal
update controls; image-pull failures now stop before recreation.

Guarded updates support **approved pins** and opt-in **latest tracking**. In latest
mode the button reads **Update latest**. One click pulls the configured application
repositories' `:latest` tags, resolves them once to immutable digests, verifies a
matching Git revision across the application images, and deploys that snapshot.
No new approval is required for each release. A tag moving during deployment cannot
change its target. A failed pull, missing digest or mixed release stops before any
service or Compose source changes. Database images are never tracked or updated.

Latest tracking trusts the configured repositories' publishing process. It does not
independently verify GitHub CI or prove that a future migration is compatible with
rollback. Publish compatible releases to `latest`; handle destructive schema changes
separately. Credentials stay in kissd's registry settings.

## Pins file for a compose file in git

Use a pins file when the compose file is in git. Without it, a guarded update writes
the image digests into the compose file, and `git pull` then fails on the host.

1. Keep a tag, for example `:latest`, in the tracked compose file.
2. Put `kissd.pins.yml` next to the compose file. Make it a regular file that only
   its owner can write (mode 600). Add it to `.gitignore`.
3. Write one digest image for each application service in it:

   ```yaml
   services:
     api:
       image: registry.example/api@sha256:<64 hex characters>
   ```

kissd adds the pins file last to each compose run of the project: Save & apply,
Update, Restart, the container Update, approval and guarded updates. Compose merges
the files in order, so the pinned digest replaces the tag. The configuration hash
does not change, because it excludes the application image fields.

A guarded update then writes the new digests to the pins file, not to the compose
file. A rollback writes the previous digests to the pins file. The tracked compose
file never changes on the host.

The pins file may contain only `services.<name>.image` with a digest reference.
kissd refuses to run any compose command for the project when the file is a
symlink, is larger than 64 KB, can be written by the group or others, or has other
content. The Compose page shows "Images pinned by kissd" or "Invalid kissd.pins.yml".
The Compose page cannot open or edit the pins file.

Before you add a pins file to a running project, write the digests of the running
images. Then the first compose run with the pins file changes nothing.

## Loadout approval

First set the desired API/replica/web image digests in the Compose file and pull
those exact images. Verify their OCI revision labels, the successful main workflow,
and compatibility with the current database schema. Run the included approval
helper inside kissd. For example:

```sh
docker exec kissd node tools/approve-loadout-update.mjs \
  --project loadout-staging \
  --revision <40-character-commit> \
  --origin https://dev.loadout.be \
  --ci-run https://github.com/iwg-it/iwg/actions/runs/<run-id> \
  --backward-compatible --latest
```

Use project `loadout` and origin `https://game.loadout.be` for live. Run the dev
update and functional checks before live. This is a one-time setup for the named
application repositories. Later releases need only a click on **Update latest**.
The helper records the initial owner-verified CI URL; it does **not** independently
authenticate to GitHub to verify future releases. Omit `--latest` to keep explicit
approval for every release.

For another compatible project, add `imageTags` to its policy, with one
`service: "repository:latest"` entry for each selected application service. Each
repository must match that service's initial `approvedImages` entry. The current
Compose and running images must already be pinned. Existing policies without
`imageTags` retain their approved-pin behavior. All selected latest images must
have the same 40-character `org.opencontainers.image.revision` label.

Approval stores a hash of the complete effective Compose configuration with only
the selected application image fields removed. Changes to environment variables,
ports, volumes, database image, networks or other settings require fresh owner
review and approval. The helper does not print resolved configuration or credentials.
Private registries must be configured in kissd's Settings for images not already
available locally.

## Approval in Settings

You can also approve in the kissd UI: **Settings → Guarded projects**. The approval
is a separate step. An update never approves itself. The UI and the CLI helper call
the same server function, so they do the same checks and write the same policy.

| Status                | Meaning                                              | Actions                                              |
| --------------------- | ---------------------------------------------------- | ---------------------------------------------------- |
| Approved              | The configuration matches the policy.                | Review changes. Loadout: Approve release.            |
| Configuration changed | The hash differs. A guarded update stops.            | Review changes, Accept configuration. Loadout: Approve release. |
| Not guarded (Loadout) | Loadout services, but no `kissd-update.json`.        | Create policy.                                       |
| Policy invalid        | The policy file cannot be read or is not valid.      | None. Fix the file on the host.                      |
| Busy                  | An update runs or a recovery is pending.             | None.                                                |
| Cannot check          | kissd cannot read the configuration (for example, Infisical does not answer). | None. |

A Loadout project has one compose file and the services `<name>-api`,
`<name>-api-replica`, `<name>-web` and `<name>-postgres`. The project that runs
kissd is never listed.

- **Accept configuration** works for each guarded project. It changes only
  `configurationHash` and `hashVersion`. The images, revision, CI run, services,
  database and checks stay the same.
- **Approve release** and **Create policy** are for Loadout projects only. The form
  asks for the revision, the public origin, the CI run URL, the check box "I checked
  this CI run and the database compatibility", and latest tracking. kissd checks the
  URL format, the pinned digests and the revision label of each image. It does not
  check GitHub. The CI check is your statement, as with the helper.
- Each approval asks for the admin password again (elevated session). kissd refuses
  it while an update runs, a recovery is pending or kissd maintenance is active. It
  uses the same `update.lock` as an update.
- kissd copies the previous policy to `.kissd/previous-policy-<id>.json`, writes the
  new policy, and validates it. If the new policy is not valid, the previous one
  comes back.
- kissd writes one log line and sends an ntfy message (when ntfy is set up): the
  project, the type (configuration or release) and the short revision. No values.

### Hash version 2

A policy with `"hashVersion": 2` hashes the configuration after kissd replaces each
Infisical value with `<infisical:KEY>`. A key rotation in Infisical then keeps the
hash. A new or removed key, a value from `.env` or from the compose file, and every
other setting still change it. Each new approval writes version 2. A policy without
`hashVersion` keeps the old hash (values count) until you approve it again, so a
kissd upgrade does not stop the guarded updates that you have now.

### Masked diff

At each approval kissd stores `.kissd/approved-config.json` (mode 600). Before it
writes the file, it replaces each value under `services.<name>.environment` and each
string that holds a value from Infisical or from the project `.env` with an
8-character HMAC fingerprint. The HMAC key is random and stays in the data volume as
`approval-fingerprint.key` (mode 600). Without the key, a fingerprint of a short
password cannot be guessed.

**Review changes** compares this snapshot with the current configuration. It shows
paths and the kind of change (`added`, `removed`, `changed`, `value changed`). It
shows a value only for a change outside `environment` that is not masked, for
example a port. A policy from before this feature has no snapshot, so its first
approval shows no diff.

The Loadout recipe requires:

- No running or paused games before mutation.
- Two ready API instances with distinct IDs and exactly one MQTT ingest owner.
- Healthy public `/api/health` and `/venues` responses.
- A fresh follower-first API order, followed by the web service.
- PostgreSQL excluded from the service replacement list.

The recipe uses `docker`, Node inside the web container, `curl`, and the existing
PostgreSQL tools. It does not install host software or send release emails.

## Update behavior

1. Read the policy and effective Compose configuration. Refuse configuration drift
   or unpinned current images. Resolve latest tags once when configured, or enforce
   the exact approved digests and revision in approved-pin mode.
2. Resolve the current containers and record protected services. Run preflight and
   health checks. If the target images and the accepted settings are already
   running, report a healthy no-op without restarting services or creating a
   database dump. See [Settings changes](#settings-changes).
3. Save private Compose/environment/policy snapshots and prepare the actual old
   running image pins for rollback. Check free space against PostgreSQL database
   size with additional headroom. Create a custom-format dump and verify its archive
   using `pg_restore --list` before replacing any service. Archive listing reads only
   the header/table of contents; its input is drained after the command exits so a
   larger valid dump does not cause a broken-pipe failure. A nonzero listing result
   still blocks the update. This check does not perform a full restore rehearsal.
4. In latest mode, write the resolved application pins to the Compose file, or to
   `kissd.pins.yml` when the project has one, only after backup verification. Replace each selected service with
   `up -d --no-deps --pull never`. Wait for its
   Docker healthcheck when present, run application health checks, and verify its
   image and restart count. No project-wide `up` runs in this path.
5. If a replacement or health gate fails, write the actual previous image pins back
   to the Compose file (or the pins file) and restore touched services in reverse order. Verify health
   and protected services again. A failed update is reported as failed even when
   rollback succeeds. The Compose file then points at the previous images; review the
   failure before retrying. Latest mode resolves the tags again on the next click;
   approved-pin mode requires restoring the desired pins before retrying.

### Settings changes

A guarded update also replaces a service when only its settings changed, for example
an environment value, a port or a volume. Accept the configuration first, then run
the guarded update. A new release is not necessary.

- Compose stores a hash of the settings in a label of each container. kissd compares
  this label with `docker compose config --hash`, with the running image on both
  sides. A new secret value changes the hash too, so the next guarded update applies it.
- The path is the same: backup, one service at a time, health checks, rollback.
- kissd never replaces a service outside the policy, such as the database. It reports
  that the settings of this service changed.
- Each update saves the compose file in its private run directory. For a rollback,
  kissd finds the saved file that gives the exact hash of each running container. It
  puts this content in the compose file, restores the containers, and puts the accepted
  file back.
- When no saved file matches (for example after a key rotation), kissd gives a warning
  before it starts. A rollback then restores only the images, not the settings.
- After a rollback, the accepted configuration still holds the bad setting. Correct it
  before the next update.

The dashboard disables bulk restart and individual updates for guarded projects.
Save & guarded update / Save & update latest uses the same guarded path. Direct API calls have the same
checks. Concurrent clicks attach to the current deployment; they do not start a
second replacement sequence. Maintenance and deployment startup reserve their work
before awaiting filesystem or Docker operations.

## Recovery and limits

Backup failures identify the failed step (database size, free space, dump creation,
archive file checks or archive listing). The dashboard never exposes command stderr
or database object names. A backup failure leaves application containers and Compose
image pins unchanged; diagnose that step and retry after correcting its cause.

Closing the browser does not cancel a running deployment. A private `.kissd/`
directory in the project contains a per-run `status.json`, configuration snapshots,
rollback Compose file and database archive. The journal records the touched service
before each replacement. These files are not exposed through the Compose backup API.
They can contain secrets and must stay private. An in-directory `.gitignore` excludes
the journal, environment snapshots and database archives from Git. Backups currently require owner-
managed retention; check disk use and remove old backups deliberately.

If kissd or the host stops mid-update, the persistent `update.lock` blocks another
mutation. If automatic rollback fails, it also retains this lock. Inspect the journal
and the actual containers, restore a known compatible release, verify health, and
only then remove that project's lock. Do not clear a lock while its deployment is
still running.

Automatic rollback never restores database data. Image rollback is appropriate only
for releases compatible with the existing schema. A destructive migration or a
failed database needs a separate recovery decision; blindly restoring an old dump
could discard customer data. If configuration changes externally during an update,
automatic rollback stops instead of overwriting those owner edits.

Self-update/restart uses a persistent `self-maintenance.lock` in kissd's data
volume. The detached host script removes it when it exits, including on pull failure.
If launch or host recovery interrupts cleanup, inspect the operation and remove the
marker only after confirming that no self-maintenance is still running.

Guarded updates currently support one Compose file, one container per selected
service, and PostgreSQL backups. They do not support replacing kissd itself through
a guarded project policy. Health checks and the CI approval must match the application;
a successful deployment does not establish its performance capacity. Keep a recovery
window, external backups, and release-specific migration review.

## Reproducible Docker integration check

`integration/guarded-update.mjs` runs inside an isolated candidate panel with its own
fixture password, data volume, Docker socket, and a dedicated empty workspace bind.
It requires `SELF_NAME=kissd-safe-panel-<8-hex-id>` and `KISSD_INTEGRATION_ONLY=1`.
Never set these on the live panel. Supply the workspace path
`.../kissd-safe-checks-<8-hex-id>`, the verified candidate image by digest, and the
installed registry image ID as its three arguments.

The check creates a local-only temporary registry, tiny API/web fixtures and a real
PostgreSQL database with an archive larger than the input pipe buffer. It exercises
successful sequential replacement, verified backup,
a healthy no-op, refusal of bypass controls, failed-health rollback, and preservation
of database writes made during rollback. It cleans up its uniquely named stack and
registry. The production database and application projects are not test targets.
