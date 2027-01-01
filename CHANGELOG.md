# Changelog

## 2027-01-01

- Fix guarded updates that ignored a settings change. A guarded update replaced a container only for a new image, so an accepted change to the compose file (for example a new environment value) waited for the next release, and kissd reported a healthy no-op. Now kissd compares the settings of each container with the accepted configuration and replaces the services that differ, with the same backup, health checks and rollback. A rollback also restores the previous settings when a saved compose file matches them exactly; if not, kissd gives a warning before it starts. Services outside the policy, such as the database, are reported and never replaced.

## 2026-12-15

- Fix the app install behind an auth proxy such as Cloudflare Access. The browser fetched the web app manifest without cookies, so the proxy sent the login page instead, and the browser did not offer the install. The manifest link now sends the cookies (`crossorigin="use-credentials"`).

## 2026-12-07

- Add the pins file `kissd.pins.yml` for guarded projects with a compose file in git. The tracked file keeps a tag such as `:latest`. kissd adds the pins file last to each compose run of the project, so the pinned digests win. A guarded update and its rollback write the digests to the pins file, so the tracked file never changes and `git pull` keeps working. The configuration hash stays the same. kissd refuses to run compose when the pins file is a symlink, is too large, can be written by others or holds more than digest images. The Compose page shows the pins state and cannot edit the file. Projects without a pins file work as before.

## 2026-12-03

- Approve guarded projects in Settings → Guarded projects. Each guarded project gets "Accept configuration", which changes only the configuration hash. Loadout projects also get "Approve release" and "Create policy", with the same checks as the CLI helper. The helper now calls the same server function. Each approval needs the admin password again, keeps the previous policy and sends an ntfy message. A masked diff shows what changed since the last approval, without environment or secret values. New approvals use hash version 2, which counts the Infisical key names, not their values, so a key rotation needs no new approval. Existing policies keep the old hash until you approve them again. A stopped update links to the new section.

- Read compose secrets from Infisical. Add a "Secrets (Infisical)" section to Settings with a machine identity and a connection test. A project opts in with a `.infisical` file next to its compose file. kissd reads the values for each compose run, gives them to `docker compose` as environment variables, and masks them in the output. When kissd cannot read the values, it runs no compose command. The client secret is stored server-side only, and a domain change drops it. The Compose page shows the Infisical folder, a leftover `.env` and an invalid marker.

## 2026-11-03

- Fix false guarded-update backup failures for larger PostgreSQL dumps: drain archive input after `pg_restore --list` finishes, preserve its failure status, and keep all service changes gated on successful verification. Name the failing backup step without exposing database stderr. Add regressions for early successful exit and invalid archives.

- Allow guarded projects to track `latest` without approving every release. Resolve each application tag once to immutable digests, reject mixed release revisions and failed pulls, preserve the protected configuration, and retain verified backups, sequential health gates and image rollback.

- Fix the guarded Compose adapter to inspect running service containers through `docker compose`. Add a regression check for a healthy no-op through the complete adapter.

- Add opt-in guarded project updates for explicitly approved image digests. Keep protected services unchanged, check preconditions and backup capacity, verify PostgreSQL archives, replace application services sequentially, check health after each replacement, and restore the previous application pins on failure. Preserve external configuration edits and retain private recovery journals and locks when automatic recovery cannot complete. Enforce the same policy across project and container controls, block overlapping maintenance, and show guarded controls in the dashboard. Include a Loadout approval recipe, strict image-pull handling, self-maintenance markers, automated safety tests, and deployment/recovery guidance.
