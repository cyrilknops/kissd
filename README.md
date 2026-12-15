<div align="center">

# 💋 kissd

**Keep It Super Simple Dashboard**

Your whole Docker host in a browser — containers, metrics, alerts, pruning and
terminals — from **one container that installs nothing on your machine**.

[![Licence](https://img.shields.io/github/license/cyrilknops/kissd?color=6f42c1)](LICENSE)
[![Stars](https://img.shields.io/github/stars/cyrilknops/kissd?color=f5a623)](https://github.com/cyrilknops/kissd/stargazers)
![Memory](https://img.shields.io/badge/RAM_at_rest-31_MB-2ecc71)
![Host packages](https://img.shields.io/badge/host_packages_installed-0-4f8cff)
![Node](https://img.shields.io/badge/node-22-339933?logo=node.js&logoColor=white)
![React](https://img.shields.io/badge/react-18-61dafb?logo=react&logoColor=white)

</div>

---

## 💋 The name

**K**eep **I**t **S**uper **S**imple **D**ashboard. Pronounced *kissed*.

Which is also the design brief. It is a peck on the cheek, not a French kiss —
kissd keeps its tongue well clear of your nginx config. It touches your host
lightly, leaves nothing behind, and does not move in and rearrange the
furniture.

## 🤔 Why

Most self-hosted server panels want to *own* the machine. They install their own
nginx, take ports 80 and 443, manage your certificates, and run a package
manager behind your back. If you already have a reverse proxy — Nginx Proxy
Manager, Traefik, Caddy — that is a fight you did not ask for.

Worse, several of them only show you the containers *they* created. Point one at
an existing host with twenty running services and you get a shrug and an empty
list.

kissd does the opposite. It shows **what is already there**, changes nothing
about how your host is arranged, and gets out of the way.

## 📊 By the numbers

| | |
|---|---|
| 🧠 **Memory at rest** | **31 MB** |
| ⚡ **Cold start** | **1.4 s** |
| 🏃 **22 containers listed in** | **0.16 s** |
| 📦 **Image** | **469 MB** |
| 📜 **Source** | **3,678 lines** (1,585 server · 2,093 web) |
| 🔌 **Runtime dependencies** | **8** server · **5** web |
| 🗄️ **Database** | **none** — settings are one JSON file |
| 🩹 **Packages installed on your host** | **zero** |

## ✨ What you get

| | |
|---|---|
| 📦 **Containers** | Every container on the host, as cards grouped by compose project, with live CPU, memory, health, ports and uptime |
| 🔍 **Detail page** | Per-container stats, mounts, networks, published ports, restart policy, failing healthcheck output, and live logs |
| 📈 **Metrics history** | Background collection, persistent host/container graphs, 1h–7d timeframes, downtime and health timelines, peaks and restart events |
| 🎛️ **Actions** | Start, stop, restart, and update via `docker compose pull && up -d`, resolved from each container's own compose labels — one service, or a whole project at once from its group header. **Restart all** bounces a whole project with `docker compose restart` |
| 📈 **Host metrics** | Total and per-core CPU usage, load, memory, swap, network throughput, per-mount disk usage |
| 🔔 **Alerts** | ntfy push when a container stops, goes unhealthy, or enters a restart loop — plus disk, memory and load thresholds. Muted automatically for whatever is mid-update |
| 🔑 **Registries** | Private registry logins in Settings, applied to every `docker` the panel runs — no `docker login` on the host |
| 📝 **Compose** | View and edit the compose file behind any project, with validation, automatic backups and one-click apply |
| 🧹 **Maintenance** | Disk usage breakdown and per-target pruning, with in-use volumes listed read-only and unused volumes handled one at a time |
| 💻 **Terminals** | A shell in any container, a root shell on the host, and Claude Code — all in the browser |
| 📱 **Phone-ready** | The same panel on a phone: the sidebar becomes a drawer, dialogs become sheets, and it installs to the home screen as a PWA |

Everything is one screen deep. No wizard, no onboarding, no marketplace, no
telemetry.

### 📱 On a phone

kissd ships a web app manifest and a service worker, so **Add to home screen**
(or Chrome's install prompt, which the sidebar surfaces as an **Install app**
button) gives you a standalone app with no browser chrome. Opening it offline
shows the panel rather than a browser error page — it just has no data until
the server is reachable again.

The install also works behind an auth proxy such as Cloudflare Access: the page
asks for the manifest with its cookies (`crossorigin="use-credentials"`), so the
proxy lets the request through.

The service worker caches only the app shell and its hashed assets. Nothing
under `/api/` is ever cached, so you are never looking at a stale container
list, and no authenticated response is written to disk.

## 🏗️ How it works

```mermaid
flowchart LR
    B["🌐 Browser"] -->|HTTPS + websockets| P["🔀 Your reverse proxy"]
    P -->|http · no published ports| K["💋 kissd :8090"]

    K -->|"/var/run/docker.sock"| D["🐳 Docker Engine"]
    K -->|"/proc/1/* · pid: host"| H["🖥️ Host metrics"]
    K -->|"nsenter into PID 1"| S["⌨️ Host shell"]
    K -->|"docker compose pull && up -d"| C["📄 Your compose files"]
    K -->|HTTP POST| N["🔔 ntfy"]

    style K fill:#4f8cff,stroke:#2d5fb8,color:#fff
```

kissd publishes **no host ports**. Your proxy reaches it over a shared Docker
network, so there is nothing on the host for it to collide with.

## 🚀 Install

You need Docker with the compose plugin, and a reverse proxy in front — kissd
publishes no host ports and its session cookies are `Secure`, so it expects
HTTPS.

```bash
git clone https://github.com/cyrilknops/kissd.git
cd kissd
cp .env.example .env
```

Set a password and a session secret in `.env`:

```bash
openssl rand -hex 32    # use this for KISSD_JWT_SECRET
```

Then bring it up:

```bash
docker compose up -d
```

That pulls [`cyrilknops/kissd`](https://hub.docker.com/r/cyrilknops/kissd) from
Docker Hub — no build, no toolchain, ~110 MB. `KISSD_TAG` in `.env` picks which
build you run:

| `KISSD_TAG` | Moves? | Use it when |
|---|---|---|
| `latest` *(default)* | yes, on every merge to `main` | you want the panel's **Update** button to fetch the newest build |
| `sha-<commit>` | never | you would rather pin, and upgrade deliberately |

Images are **amd64 only**. On arm64 — a Pi, Graviton, Apple Silicon — build it
yourself as below.

<details>
<summary>🔨 Or build the image yourself</summary>

<br>

Tag your build and point `KISSD_TAG` at it. Nothing else changes:

```bash
docker build -t cyrilknops/kissd:dev .
echo "KISSD_TAG=dev" >> .env
docker compose up -d
```

Rebuilding is then `docker build -t cyrilknops/kissd:dev . && docker compose up -d`.
Because the tag only exists locally, the panel's **Update** button cannot swap in
someone else's build: the self-update skips pulling buildable services and rebuilds the configured source.
For other locally built projects, use an explicit build/apply workflow or a guarded policy.

</details>

Point your proxy at `kissd:8090`. **Websocket upgrades must be enabled** — the
terminals and log streaming will not work without them.

> 💡 Claude Code is **not** in the image — it is ~270 MB and would be pulled on
> every update. Install it with a button from the Terminal page instead; it
> lands in the `data/` volume and survives rebuilds. If your host has no
> outbound npm access at runtime, build the image yourself with
> `docker build --build-arg WITH_CLAUDE=1 -t cyrilknops/kissd:dev .` and set
> `KISSD_TAG=dev`.

<details>
<summary>📋 Nginx Proxy Manager settings</summary>

<br>

| Field | Value |
|---|---|
| Scheme | `http` |
| Forward hostname | `kissd` |
| Forward port | `8090` |
| Websockets Support | **on** ← required |
| Force SSL | on |

kissd joins an external network named `proxy-tier` by default. Change that in
`docker-compose.yml` to whatever network your proxy is on.

</details>

## ⚙️ Configuration

`.env` holds only what is needed to boot:

| Variable | Purpose |
|---|---|
| `KISSD_ADMIN_USER` / `KISSD_ADMIN_PASSWORD` | Login. Hashed at boot; never written to disk. |
| `KISSD_JWT_SECRET` | Signs session cookies. Changing it logs everyone out. |
| `KISSD_TAG` | Which `cyrilknops/kissd` tag to run. `latest` by default; `sha-<commit>` to pin, or a tag you built yourself. |
| `REPO_DIR` | Where your compose files live. Bind-mounted at the *same* path inside the container so `docker compose` resolves relative binds correctly. |
| `NTFY_URL` / `NTFY_TOPIC` / `NTFY_TOKEN` | Optional first-run seed for notifications. |

Everything else — metrics retention, ntfy server, auth mode, registry logins, alert toggles,
thresholds, cooldown, hysteresis, update muting — lives in **Settings** and is stored in
`data/settings.json` (mode 0600). Changes apply immediately, with no restart.

🔐 ntfy and registry credentials never travel back to the browser. The UI shows
*set / not set* plus a four-character hint, and only overwrites a secret when
you type a new one.

### 📈 Metrics history

Overview shows live usage for each **logical CPU** (including SMT/hyperthreads),
identified by its Linux CPU number, with a percentage and usage bar refreshed
every **3 seconds**. A new CPU shows a dash until two samples are available.
The CPU card shows aggregate host usage. The historical **CPU utilization**
chart plots the host average and each logical CPU, with controls to show all
cores, the aggregate only, or selected cores. Per-core history is sampled every
**30 seconds** and starts after this update; older history remains aggregate-only.

Container cards and details show configured **Docker CPU pinning** separately
from CPUs used in the latest sample. Container CPU charts also show per-core
usage when Docker exposes per-CPU counters. Many **cgroup v2** hosts expose only
aggregate container usage; kissd labels per-core data as unavailable there.
CPU pinning is a scheduling limit, not proof of which CPU executed a container,
and containers can move between CPUs during a sample.

**Metrics** shows the host or a container over **1h, 3h, 1d, 3d, or 7d** (7d by
default). CPU, memory, network traffic, host load/disk/swap, container disk I/O
and process counts are sampled every **30 seconds** in the server, even when
no browser is open. Overview and container detail also show historical CPU
and memory charts. Hover over a graph, or focus it and use the arrow keys,
to inspect samples across the charts. Longer windows show bucket averages
and peaks, preserving sampled spikes.

History lives in **`data/metrics.sqlite`** on the existing data volume and
survives panel restarts and updates. **Settings › Metrics history** controls
retention: **7 days** by default, configurable from **1 to 90 days**. Lowering
it deletes older samples when saved; expired data is also cleaned up hourly.
Chart timeframes currently cover at most 7 days. More retention uses more disk.
The server requires Node **22.13+**, including its built-in SQLite module;
the supplied Docker image already meets this requirement.

Container downtime and unhealthy periods are shaded on every chart and listed
with timestamps and durations. Availability is running/healthy time divided
by observed time; stopped, paused, restarting and intentionally stopped
containers count as down. A starting healthcheck is unknown. Docker restart
counter changes and replacements are listed as events; history follows the
container's **name**, including when a compose update changes its ID.

These are Docker observations, not external endpoint checks. Outages shorter
than the sample interval can be missed. Time before collection began, missing
observations and periods when kissd itself is offline remain **unknown**;
they do not count as confirmed downtime or improve availability. Host coverage
shows how much of the requested window was observed. Existing history cannot
be reconstructed retroactively.

### 🔑 Private registries

Docker keeps registry logins **per client**, not in the daemon: `docker login`
writes them to the calling user's config, and the CLI attaches them to each
pull. So a login done over SSH is invisible to kissd, and a private image that
pulls fine from a host shell fails in the panel with:

```
pull access denied, repository does not exist or may require authorization:
authorization failed: no basic auth credentials
```

Add the registry under **Settings › Container registries** instead. Credentials
are written to `data/docker/config.json` (mode 0600), which every `docker` the
panel runs points at via `DOCKER_CONFIG` — so one login covers container
updates, project updates and compose apply alike, including the detached
self-update that runs in the host's namespaces. **Test logins** verifies each
one against the real registry before you rely on it, and removing a registry
removes its credential rather than orphaning it.

### 🗝️ Secrets from Infisical

kissd can read the secrets of a compose project from
[Infisical](https://infisical.com) on each compose run. Then the secrets do not
have to be in a `.env` file on the host.

1. In Infisical, make a machine identity with Universal Auth. Give it read
   access to the project. Read-only is sufficient.
2. In kissd, open **Settings › Secrets (Infisical)**. Fill in the domain, the
   project ID, the environment, the client ID and the client secret.
3. Click **Test connection**. The test logs in and shows the number of keys in
   the root folder. It shows no key names and no values.
4. Put a `.infisical` file next to the compose file of each project that must
   use Infisical. Commit it with the project.

The `.infisical` file holds only `KEY=VALUE` lines. Lines that start with `#`
are comments. An empty file is valid.

| Key              | Default                          | Meaning                              |
| ---------------- | -------------------------------- | ------------------------------------ |
| `INFISICAL_PATH` | `/<name of the project folder>`  | The Infisical folder of the project  |
| `INFISICAL_ENV`  | The environment in Settings      | Another environment for this project |

```sh
# shop/.infisical
INFISICAL_PATH=/shop
```

The compose file reads the values with `${VAR}`. kissd gives them to
`docker compose` as environment variables. A value from Infisical overrides the
same key in `.env`. This is the normal compose rule.

How kissd uses the values:

- kissd reads them for Update, Update all, Save & apply, Restart all, the
  single-container Update and guarded updates. Guarded health checks do not get
  them.
- kissd reads them again for each run. It keeps them in memory only and writes
  no value to disk or to the log.
- kissd replaces each value of 6 characters or more with `••••` in the output
  that it shows.
- **Fail closed:** when a project has a `.infisical` file and kissd cannot get
  its values, kissd runs no compose command and shows the error. The running
  containers stay as they are.
- A project without a `.infisical` file runs as before.
- The project that runs kissd cannot use a `.infisical` file. Its self-update
  runs on the host without the values.
- The client secret is stored in `data/settings.json` (mode 0600). The browser
  gets only "set" and the last 4 characters. When you change the domain, give
  the client secret again: kissd does not send a stored secret to a new domain.

The Compose page shows an **Infisical** label on each project with the file, a
warning when its `.env` still exists, and an error label when the file is not
valid.

## 🔔 Alerts

Threshold alerts use **hysteresis and a cooldown**, so a disk hovering at 85%
sends one notification rather than one every 30 seconds, and only announces
recovery once it has clearly dropped back.

Container alerts fire on **state transitions**, so a container you stopped on
purpose does not nag you. The first poll after a restart takes a silent
baseline.

Restart loops are counted over a **rolling window** (default: 3 restarts within
60 minutes). Comparing only against the previous poll would miss a slow loop — a
container restarting every few minutes never shows a spike between two
30-second samples, yet it is still looping.

### 🔕 Muted while updating

An update, a compose apply and a restart all take containers down *on purpose*,
so pushing "container stopped" and then "container is back up" for each one is
noise about something you are already watching on screen. kissd mutes alerts
for exactly the scope being worked on — one container for a container update,
one project for a project update, apply or restart — for as long as the compose
run takes, plus a **settle grace** (default 180 s) for the container to come
back and pass its healthcheck.

The mute is deliberately narrow in two ways:

- **Only the scope being touched.** Every other container on the host still
  alerts normally throughout.
- **The pre-update state stays the baseline.** A service that goes down for an
  update and never comes back is still reported once the mute lifts — the
  silence covers the update, not its outcome.

Mutes carry absolute deadlines and are stored in `data/alert-mutes.json`, so
they survive kissd replacing itself: the detached self-update gets a fixed
five-minute window that the new container picks up where the old one left off.
A run whose process dies mid-update is worth only its grace period, never the
full window, so nothing can silence the host indefinitely.

Both the toggle and the grace period live in **Settings › Container alerts**,
which also lists whatever is muted right now.

## 🛡️ Guarded application updates

Projects such as Loadout can use **Guarded update** instead of a bulk recreation.
An owner-approved `kissd-update.json` pins the exact application release and protects
the database and other settings. The update verifies a PostgreSQL backup, replaces
application services one at a time, checks health, and rolls application images back
on failure. Running deployments block conflicting maintenance and retain a private
recovery journal if recovery needs attention.

Opt into `latest` tracking once to get an **Update latest** button. Each click pulls
the application tags, freezes matching release digests, and uses the guarded path.
No release-by-release approval is needed. Existing pinned policies keep their
explicit approval behavior. The publishing pipeline must keep `latest` compatible
with the existing database; schema-breaking releases need separate handling.
Other projects retain their normal controls, with failed image pulls stopping the update. See the
[setup, approval and recovery guide](docs/guarded-updates.md).

Is the compose file in git? Keep `:latest` in it and add `kissd.pins.yml` next to it
(mode 600, in `.gitignore`). kissd adds that file last to each compose run, so the
pinned digests win. A guarded update writes the new digests to the pins file, so the
tracked file never changes and `git pull` keeps working.

You can approve in the UI too: **Settings → Guarded projects**. When a guarded update
stops because the configuration changed, review the masked diff there and click
**Accept configuration**. Loadout projects also get **Approve release** and **Create
policy**, with the same checks as the CLI helper. Each approval asks for the admin
password again, keeps the previous policy and sends an ntfy message. The diff never
shows environment values or secret values. With hash version 2, a key rotation in
Infisical needs no new approval.

## 🔁 Restart all

The container cards have had a **Restart** button all along; **Restart all** is
the same thing for a whole compose project. Next to **Update all** in the
Containers group header, and next to **Update** on the Compose page, it runs
`docker compose restart`: every container in the project stops and starts
again, keeping its image, its volumes and its identity.

Nothing is pulled, removed or recreated — which is exactly the point, and also
the one thing to know about it. A compose file edited since these containers
were created is **not** picked up by a restart; **Save & apply** and **Update**
are the buttons that reconcile a container with its file. Restart is for a
service that has wedged itself and needs turning off and on again.

One click bounces a whole stack, so it asks for confirmation first — unlike the
per-container Restart button, which only ever affects the card it sits on.

The project containing kissd itself is handed to the host, the same way an
update of kissd is: restarting the project restarts kissd, which would
otherwise kill the request that asked for it. The panel drops out for a few
seconds and comes back.

## 🧹 Pruning

The Maintenance page prunes dangling images, unused images, stopped containers,
build cache and unused networks — each behind its own confirmation showing what
will be freed.

> ⚠️ **There is deliberately no bulk volume prune.** Docker treats a named
> volume as "dangling" whenever its container merely isn't running, so
> `docker volume prune` happily destroys live data. On the host this was built
> for, it would have taken out a 210 MB MongoDB volume whose container simply
> wasn't running that day.

kissd lists volumes that are in use by name, size and compose project without
offering a delete action. Unused volumes are listed separately and can be
deleted one at a time — each requiring your password *and* the volume name typed
out. The refcount is re-checked at the moment of deletion, so a volume that got
attached in the meantime is refused.

Reported figures are what a prune would **actually free**, which is not always
what `docker system df` prints in its RECLAIMABLE column — that number counts
total-minus-unused and can claim 75% reclaimable while most images are in
active use.

## 📝 Editing compose files

The Compose page lists every project on the host and lets you edit the compose
file behind it. Saving is deliberately careful:

- Only files Docker itself reports as a project's compose file can be opened —
  the allowlist is rebuilt from container labels on every request, so no path
  outside it is reachable, `.env` files included.
- The previous version is backed up into the kissd data volume, not your repo.
- After writing, `docker compose config` validates the result. If it does not
  parse, the file is **rolled back automatically** and the error is shown.
- Saving checks the file's mtime, so an edit made elsewhere since you opened it
  is refused rather than silently overwritten.

**Save** writes to disk without touching anything running. **Save & apply**
follows it with `docker compose up -d` and streams the output.

## 🔒 Security

kissd holds the Docker socket and can open a root shell on the host. **It is
root-equivalent access to your server.** That is the point of the tool, but be
deliberate about it:

- 🔑 Put it behind HTTPS and treat the login as a root password.
- 🚧 Consider an IP allowlist or basic auth at the proxy, *in front of* kissd.
- ⏱️ The host shell is gated behind re-entering your password, which mints a
  separate token valid for five minutes. That slows an attacker down; it does
  not stop one who has your password.
- 🐢 Login is rate-limited to five attempts per fifteen minutes.

The container runs `privileged` with `pid: host`. Both are required: `pid: host`
so host metrics come from the host's namespaces (`/proc/1/net/dev`,
`/proc/1/mounts`) rather than the container's, and `privileged` so `nsenter` can
reach PID 1 for the host shell. **If you do not want a host shell, drop both** —
everything except that one feature keeps working.

## 🤖 Claude Code

The **Claude** terminal tab runs [Claude Code](https://claude.com/claude-code)
right in the browser. Ask it why a container keeps restarting and it can read
the logs itself.

It is **not bundled** in the image. Hit **Install Claude Code** on the Terminal
page and it is fetched on demand — about six seconds — into
`data/npm-global/`. Because that is the mounted volume and not the image
layer, it survives container recreation, image pulls and rebuilds alike. The
same button updates it later.

Your sign-in persists in `data/home/`, so you authenticate once.

## 🛠️ Built with

**Back:** Node 22 · Express · dockerode · node-pty · ws
**Front:** React 18 · Vite · xterm.js · react-router
**Storage:** a JSON file. That's it.

The whole thing is one multi-stage `Dockerfile`.

## 🤝 Contributing

Issues and pull requests welcome. The bar for a new feature is simple: **does it
survive the name?** If it needs a wizard, a plugin system, or a second database,
it probably belongs somewhere else.

```bash
# backend — needs the Docker socket and the two required env vars
cd server && npm install
KISSD_ADMIN_PASSWORD=dev KISSD_JWT_SECRET=dev DATA_DIR=./data node src/index.js

# frontend — Vite proxies /api and /ws to :8090
cd web && npm install && npm run dev
```

Host metrics and the host shell only work inside the container, since they read
`/proc/1/*` and `nsenter` into PID 1 — so to exercise those, build the image and
run it under a tag of your own:

```bash
docker build -t cyrilknops/kissd:dev . && KISSD_TAG=dev docker compose up -d
```

### 🐳 Publishing the image

`.github/workflows/docker-publish.yml` builds `cyrilknops/kissd` and pushes it to
Docker Hub on every push to `main`, plus on demand from the Actions tab. It tags
`latest` and an immutable `sha-<commit>`, and caches layers between runs. A cold
build takes about 70 seconds; `docker-compose.yml` runs whichever tag `KISSD_TAG`
names, so a merge to `main` is what a `latest` deployment picks up next.

Pull requests run the same build but stop before pushing, so a Dockerfile that no
longer builds fails the PR rather than `main`.

It needs two repository secrets under **Settings → Secrets and variables →
Actions**. Without them the workflow stops on its first step and names the one
that is missing, rather than failing later with "Username and password required":

| Secret | Where it comes from |
|---|---|
| `DOCKERHUB_USERNAME` | your Docker Hub account name |
| `DOCKERHUB_TOKEN` | Docker Hub → Account settings → Personal access tokens, **Read & Write** |

Forking? Change `IMAGE` at the top of the workflow to your own namespace.

## 📄 Licence

[GPL-3.0](LICENSE)

<div align="center">
<br>
<sub>Built for a VPS that already had a reverse proxy and no patience for another one.</sub>
</div>
