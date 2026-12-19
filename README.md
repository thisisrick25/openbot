# openbot

openbot is a GitHub App that posts sanitized, **read-only** [OpenCode](https://opencode.ai) reviews in response to comment commands on your repositories:

- `/review` on a pull request comment → OpenCode reviews the PR diff and openbot posts the result as a pull request review comment (always the `COMMENT` event — it never approves or requests changes).
- `/oc <prompt>` on a pull request or issue comment → OpenCode runs with your prompt in the repository context and openbot posts the result as a comment.

openbot never modifies your code: the agent runs in a hardened, allowlisted environment with `bash`, `edit`, `write`, and `webfetch` denied, and every posted text passes a secret sanitizer first.

This repository is a pnpm monorepo:

- `packages/core` — the pure engine: command parsing, write gate, repo config, workspace preparation, the agent runner, output parsing, sanitizer, prompts, and poster.
- `packages/app` — the Probot service: SQLite store, encrypted installation keys, the persistent job queue, budgets, webhook handlers, and the HTTP server (`/healthz`, landing page, `/setup`).

## P1 command reference

| Command | Where | What happens |
|---|---|---|
| `/review` | Comment on a pull request | A read-only OpenCode review of the PR diff, posted as a review comment (`COMMENT`). |
| `/oc <prompt>` | Comment on a pull request or an issue | OpenCode runs with the prompt (kept verbatim, including newlines) and the result is posted as a comment. |
| anything else starting with `/` | Comment | A short pointer reply about the supported commands (no run started, no write access required). |

Only collaborators with **admin**, **maintain**, or **write** access can trigger runs; comments from bots (including openbot's own replies) are ignored. Commands in repos whose config disables the matching mode are silently ignored.

### Per-repo config

Repositories can tune openbot with `.github/openbot.yml`. It is always read from the **base ref** — the pull request's target branch for PR commands, the repository's default branch for issue commands — never from the PR's own head. All fields are optional; unknown keys are ignored; a missing or invalid file means defaults with a warning in the service logs.

```yaml
modes:
  review: true        # /review enabled (default true)
  oc: true            # /oc enabled (default true)
  auto_review: false  # reserved for P3 (default false)
  triage: false       # reserved for P3 (default false)
  act: false          # reserved for P4 (default false)
model: ""             # model override; empty = the installation default
max_runs_per_day: 20  # per-repo daily budget (default 20)
max_diff_bytes: 100000 # diff cap before truncation (default 100000)
```

## Required GitHub App permissions

Set these on the app's **Permissions & events** page:

| Permission | Access | Used for |
|---|---|---|
| Issues | Read & write | Posting reply comments on issues and pull requests. |
| Pull requests | Read & write | Posting review comments (always `COMMENT`, never approve/request changes). |
| Contents | Read-only | Cloning the repository and reading `.github/openbot.yml`. |

## Webhook events

Subscribe the app to exactly these events:

| Event | Used for |
|---|---|
| `issue_comment` | `/review` and `/oc` triggers on pull requests and issues. |
| `pull_request` | Registered for future auto-review (no-op in P1). |
| `issues` | Registered for future triage (no-op in P1). |

## Dev GitHub App registration walkthrough

These steps register **your own** development GitHub App — there is no hosted openbot service; every deployment runs its own app.

1. **Create the app.** Go to <https://github.com/settings/apps> (or your organization's Settings → Developer settings → GitHub Apps) and click **New GitHub App**.
2. **Fill in the basics.** Pick a unique name (for example `openbot-dev-yourname`), set the homepage URL, and leave the "Identifying and authorizing users" options at their defaults. Set **Where can this app be installed?** to *Any account* so you can install it on a personal test repo.
3. **Activate webhooks.** Check **Active** under Webhook. Set the **Webhook URL** to `https://<host>/` — the public HTTPS address of the machine running openbot (for local development, point it at a tunnel you control that forwards to your local port). Set a strong **Webhook secret** (`openssl rand -hex 32` works) and note it; you will need it as `WEBHOOK_SECRET`.
4. **Set the permissions.** On the same form (or later under Permissions & events), grant exactly the [permissions above](#required-github-app-permissions).
5. **Subscribe to the events.** Subscribe to `issue_comment`, `pull_request`, and `issues` (see the [table above](#webhook-events)).
6. **Create the app and download the private key.** After creation, open the app's **General** settings, scroll to **Private key**, click **Generate a private key**, and keep the downloaded `.pem` file safe — this is `PRIVATE_KEY`. Note the **App ID** from the top of the General page — this is `APP_ID`.
7. **Install it on a test repo.** From the app's **Install App** tab (or its public install link), install the app on a test repository you own.

Your development environment is now ready; continue with the environment variables below and start the service.

## Environment variables

`APP_ID`, `PRIVATE_KEY`, and `ENCRYPTION_KEY` are required — the service refuses to start without them. `WEBHOOK_SECRET` is required by Probot at serve time.

| Variable | Required | Default | Meaning |
|---|---|---|---|
| `APP_ID` | yes | — | GitHub App ID. |
| `PRIVATE_KEY` | yes | — | GitHub App private key in PEM format; `\n` escape sequences are unescaped once at boot. |
| `WEBHOOK_SECRET` | yes | — | Secret used to verify webhook signatures (must match the app's webhook secret). |
| `ENCRYPTION_KEY` | yes | — | Secret from which the AES-256-GCM key protecting stored provider keys is derived (scrypt). |
| `DB_PATH` | no | `./openbot.db` | SQLite database file path. |
| `OPENCODE_BIN` | no | `opencode` | OpenCode CLI executable the engine spawns (must be the pinned version — see below). |
| `OPENCODE_VERSION` | no | `2.6.1` | Pinned OpenCode CLI version recorded for runs (`OPENCODE_DEFAULT_VERSION` in `packages/core/src/versions.ts`). |
| `JOB_TIMEOUT_MS` | no | `900000` | Job deadline in milliseconds (15 minutes); boot recovery uses 4× this value. |
| `CONCURRENCY_PER_INSTALL` | no | `1` | Maximum concurrent jobs per installation. |
| `INSTALL_BUDGET_PER_DAY` | no | `50` | Install-level daily run cap. |
| `PORT` | no | `3000` | HTTP listen port. |

### The OpenCode CLI

openbot runs the OpenCode CLI found at `OPENCODE_BIN` (`opencode run --standalone --format json`). It does not install the CLI itself: install **the pinned version** (`OPENCODE_VERSION`, default `2.6.1`) on the service host yourself, and verify the artifact checksum when you do. Upgrading the pin is a code change in `packages/core/src/versions.ts`.

### Provider API keys

The agent needs a model provider key (for example `ANTHROPIC_API_KEY`). Keys are stored **per installation** in the SQLite store, encrypted at rest with the `ENCRYPTION_KEY`-derived AES-256-GCM key, and are handed to the agent child process explicitly at run time. P1 has no admin UI: seeding provider keys is a manual step through the store API (`Store.setProviderEnv`). No variable beginning with `GITHUB` can ever reach the agent process.

## How a run works

1. A collaborator comments `/review` or `/oc <prompt>`. Probot verifies the webhook signature and dispatches `issue_comment.created`.
2. Comments authored by bots are ignored (no loops). Non-commands are ignored. Unsupported commands get a short pointer reply.
3. The **write gate** runs unconditionally: the commenter must have admin/maintain/write permission, checked via the GitHub API. Denials are silent.
4. Repo config is loaded from the **base ref** for PR commands (never the PR's own head) and from the default branch for issue commands. A disabled mode ends the run silently.
5. **Budgets** are checked: 50 runs/day per installation (default) and `max_runs_per_day` (default 20) per repo, counted in UTC days. When the installation budget is exhausted, openbot replies at most once per issue/PR per UTC day that the run was not started.
6. The run is enqueued as a job in SQLite. The queue starts jobs per install in FIFO order with `CONCURRENCY_PER_INSTALL` (default 1) concurrency. On boot, jobs stuck in `running` for longer than 4× `JOB_TIMEOUT_MS` are requeued.
7. The engine mints a short-lived installation token, decrypts the installation's provider env, and prepares a workspace: a shallow clone of the **base repository** fetching `refs/pull/<N>/head`, checked out at the pinned head SHA, with symlinks removed.
8. The PR diff is capped at `max_diff_bytes` (default 100000); truncation is explicitly noted in the prompt sent to the agent.
9. The agent runs as a subprocess of the pinned OpenCode CLI in a hardened, allowlisted environment: base variables (`PATH`, `HOME`, `LANG`, `TMPDIR`, `SYSTEMROOT`) plus provider variables plus hardening variables (`OPENCODE_CONFIG_CONTENT` denying `bash`/`edit`/`write`/`webfetch`, `OPENCODE_PURE=1`, `OPENCODE_DISABLE_PROJECT_CONFIG=1`, `OPENCODE_DISABLE_EXTERNAL_SKILLS=1`) — and nothing else. It is killed at the `JOB_TIMEOUT_MS` deadline.
10. The JSON output is parsed, and every posted text is sanitized: an exact match of a configured key value fails the job (nothing is posted); regex-shaped secret findings are redacted in place with `[REDACTED]`.
11. The result is posted: a `COMMENT` review for `/review`, a comment for `/oc`. Failures are logged and the job row is marked `failed` — nothing is ever commented from a failure path. Completed runs are recorded against the day's budgets.

## Local development

Prerequisites: **Node 22** (>= 22), and pnpm via corepack (the repo pins `pnpm@12.29.0` in the root `package.json`).

```sh
corepack enable
pnpm install
pnpm test                          # vitest across all workspaces
pnpm build                         # compiles core, then app (tsc -p per package)
pnpm --filter @openbot/app dev     # tsx watch src/index.ts — the webhook service
```

The plain Node equivalent of the dev script (after `pnpm build`) is:

```sh
node packages/app/dist/index.js
```

Point the app's webhook URL (step 3 of the walkthrough) at this process, exported with the required environment variables, for example:

```sh
export APP_ID=123456
export PRIVATE_KEY="$(cat openbot-dev.pem)"
export WEBHOOK_SECRET=...           # same value as in the app settings
export ENCRYPTION_KEY=...           # e.g. openssl rand -hex 32
pnpm --filter @openbot/app dev
```

Useful endpoints once it is running:

- `GET /healthz` — liveness check, returns `200 ok`.
- `GET /setup` — HTML tables of the required permissions, webhook events, and environment variables.
- `GET /` — landing page.

## Deploy notes

- Deploy as a single Node 22 process (`node packages/app/dist/index.js` after `pnpm build`) behind TLS termination; GitHub requires an HTTPS webhook URL, and openbot receives webhooks at `POST /`.
- Put `DB_PATH` on a persistent volume — the queue, budgets, installation settings, and encrypted provider keys all live in that SQLite file. Budgets reset at 00:00 UTC.
- Ensure the OpenCode CLI is installed at `OPENCODE_BIN` in the pinned version (checksum-verify the artifact) and is spawnable by the service user; `git` must also be available for workspace cloning.
- Check `GET /healthz` from your supervisor/load balancer for liveness.
- Keep `PRIVATE_KEY`, `WEBHOOK_SECRET`, and `ENCRYPTION_KEY` in your platform's secret store; none of them are ever logged, and provider keys additionally never leave the store unencrypted.

 #   T e s t   c h a n g e   f o r   b o t   r e v i e w  
 