<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/openbot-logo-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/openbot-logo-light.svg">
    <img src="assets/openbot-logo-light.svg" alt="openbot" width="320">
  </picture>
</p>

<p align="center">
  Read-only AI code review and Q&amp;A for GitHub, powered by <a href="https://opencode.ai">OpenCode</a>.
</p>

<p align="center">
  <a href="https://github.com/apps/openbot-review">Install the GitHub App</a> ·
  <a href="#quick-start-github-action">Quick start</a> ·
  <a href="#commands">Commands</a>
</p>

# openbot

openbot runs [OpenCode](https://opencode.ai) against your pull requests and issues and posts the result back to GitHub. You type a slash command in a comment and openbot replies.

- `/review` on a pull request posts a code review. The review has a verdict line, a short summary, and inline comments on the lines that need attention.
- `/oc <prompt>` on a pull request or an issue posts a direct answer to your prompt.

openbot reacts to your command with 👍, shows a placeholder while it works, and replies to your comment: in the same thread on an inline diff comment, with a quote of your command everywhere else.

The agent is **read-only**. It can read the checked-out code, but it cannot run shell commands, edit or write files, or fetch URLs. Everything it says is scanned for secrets before it is posted.

openbot works with any LLM provider that OpenCode supports (Anthropic, OpenAI, OpenCode Zen, OpenRouter, Google, Groq, Mistral, xAI, NVIDIA NIM, and the rest of the [models.dev](https://models.dev) catalog). You can store the API key under the provider's usual variable name or under one universal variable, `OPENCODE_API_KEY`.

You can run it two ways:

| Mode | What it is | Good for |
| --- | --- | --- |
| **GitHub Action** (`packages/action`) | A composite action that runs inside your own workflow | One repo or a few repos, no server to host |
| **GitHub App** (`packages/app`) | A webhook server with a job queue, budgets and encrypted key storage | Many repos or orgs, one shared deployment |

With the Action, replies come from `github-actions[bot]` by default. If the openbot GitHub App is also installed, they come from `openbot-review[bot]` (see [Posting as openbot-review[bot]](#posting-as-openbot-reviewbot)).

---

## Contents

- [Quick start (GitHub Action)](#quick-start-github-action)
- [Commands](#commands)
- [Choosing a model and provider](#choosing-a-model-and-provider)
- [Repository configuration (`.github/openbot.yml`)](#repository-configuration-githubopenbotyml)
- [What a review looks like](#what-a-review-looks-like)
- [GitHub Action reference](#github-action-reference)
- [GitHub App setup](#github-app-setup)
- [How a run works](#how-a-run-works)
- [Security model](#security-model)
- [Failures and troubleshooting](#failures-and-troubleshooting)
- [Development](#development)
- [Repository layout](#repository-layout)

---

## Quick start (GitHub Action)

**1. Add a provider key as a repository secret.** Go to *Settings → Secrets and variables → Actions* and add, for example, `ANTHROPIC_API_KEY`. If you'd rather keep one name for every provider, use `OPENCODE_API_KEY` instead (see [the universal key](#option-b-the-universal-key-opencode_api_key)).

**2. Pick a model.** Commit `.github/openbot.yml` to your **default branch**:

```yaml
model: anthropic/claude-sonnet-4-5
```

The model must be in `provider/model` form. The Action refuses to run without one and replies with instructions.

**3. Add the workflow** as `.github/workflows/openbot.yml`:

```yaml
name: openbot

on:
  issue_comment:
    types: [created]
  pull_request_review_comment:
    types: [created]

jobs:
  openbot:
    if: >-
      startsWith(github.event.comment.body, '/review') ||
      startsWith(github.event.comment.body, '/oc')
    runs-on: ubuntu-latest
    timeout-minutes: 20
    permissions:
      contents: read
      issues: write
      pull-requests: write
      id-token: write   # lets openbot post as openbot-review[bot] (step 4)
    steps:
      - uses: actions/checkout@v4
      - uses: thisisrick25/openbot/packages/action@v0
        env:
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
```

**4. (Optional) [Install the openbot GitHub App](https://github.com/apps/openbot-review)** on the repository. Without it, replies come from `github-actions[bot]`. With it, they come from `openbot-review[bot]`. See [Posting as openbot-review[bot]](#posting-as-openbot-reviewbot).

**5. Try it.** Open a pull request and comment `/review`. You can also comment `/oc what does this change break?`.

> `@v0` follows the latest 0.x [release](https://github.com/thisisrick25/openbot/releases). Pin an exact release such as `@v0.2.0`, or a commit SHA, if you want reproducible behaviour.

---

## Commands

| Command | Where | What happens |
| --- | --- | --- |
| `/review` | Pull request | Posts a review (event `COMMENT`) with a verdict line, a summary, and inline comments on blocking issues and warnings. |
| `/oc <prompt>` | Pull request or issue | Replies to your comment with an answer to `<prompt>`. The prompt is passed verbatim, newlines included. On a PR the agent also sees the diff and the checked-out code. |

Rules:

- The command must be the **first token** of the comment and must be followed by whitespace or the end of the comment. `/reviews`, `/octocat` and `please /review this` are ignored.
- Only users with **admin, maintain or write** permission on the repository can trigger openbot. Comments from everyone else are ignored without a reply or a reaction.
- Comments from bots are always ignored, which prevents loops.
- `/oc` with no prompt gets the reply `usage: /oc <prompt>`.
- `/review` on an issue gets a pointer: ``/review` only works on pull requests. On an issue, use `/oc <prompt>` instead.``
- Any other `/command` is ignored.
- If a command is disabled in `modes`, openbot stays silent.

### How openbot replies

Once a run is accepted (you have write access and the command is enabled), openbot reacts to your comment with 👍. If the run fails, it adds a 😕 reaction as well.

| You comment | While the run is in progress | When it finishes |
| --- | --- | --- |
| `/oc` on an inline diff comment (Files changed) | A reply in that thread with a line such as "⏳ Reading the codebase…" | The same reply, edited into the answer |
| `/oc` on a PR conversation or an issue | A new comment that quotes your command, then a line such as "⏳ Reading the codebase…" | The same comment, edited into the answer |
| `/review` | A new comment that quotes your command, then a line such as "⏳ Reviewing the changes…" | The placeholder is deleted and the review is posted, with the quote above the verdict line |

- The placeholder line is picked from a list of phrases for each command, so it varies from run to run. It says what kind of work is under way and does not track the run's progress.
- GitHub only has reply threads on inline diff comments. On the conversation tab and on issues, a reply is a new comment, so openbot opens it with a quote of your command and a link back to it. A quoted command can't trigger a new run, because a command has to be the first thing in a comment.
- With the Action, the placeholder links to the workflow run. If a placeholder never changes, the job was killed before it could report; the link shows what happened.
- The usage, pointer and "set `model:`" replies are posted the same way.
- GitHub sends notification emails when a comment is created, not when it is edited, so the email for an `/oc` run shows the placeholder. Reviews are new posts and arrive in full.
- Thread replies need the `pull_request_review_comment` trigger, which only the Action handles. The App listens for conversation and issue comments.

---

## Choosing a model and provider

openbot passes your model to OpenCode unchanged, so it accepts any model id OpenCode knows. Model ids look like `<provider>/<model>`. Some examples:

| Provider | Example `model:` | Native key variable |
| --- | --- | --- |
| Anthropic | `anthropic/claude-sonnet-4-5` | `ANTHROPIC_API_KEY` |
| OpenAI | `openai/gpt-5` | `OPENAI_API_KEY` |
| OpenCode Zen | `opencode/<model>` | `OPENCODE_API_KEY` |
| OpenRouter | `openrouter/<vendor>/<model>` | `OPENROUTER_API_KEY` |
| Google | `google/gemini-2.5-pro` | `GEMINI_API_KEY` |
| Groq | `groq/<model>` | `GROQ_API_KEY` |
| Mistral | `mistral/<model>` | `MISTRAL_API_KEY` |
| xAI | `xai/<model>` | `XAI_API_KEY` |
| NVIDIA NIM | `nvidia/nvidia/nemotron-3.5-lightning-30b-a3b` | `NVIDIA_API_KEY` |

The authoritative list of providers, model ids and key names is the OpenCode / [models.dev](https://models.dev) catalog. Run `opencode models` locally with your key exported to see what your key unlocks.

> NVIDIA model ids repeat the vendor: the provider is `nvidia` and the model is `nvidia/nemotron-...`, so the full id is `nvidia/nvidia/nemotron-...`. The same applies to other vendors hosted on NIM, for example `nvidia/moonshotai/kimi-k3.1-pro`.

### Option A: the provider's own key

Pass the key under the name the provider normally uses:

```yaml
env:
  OPENAI_API_KEY: ${{ secrets.OPENAI_API_KEY }}
```

### Option B: the universal key, `OPENCODE_API_KEY`

Store any provider's key as `OPENCODE_API_KEY`. openbot reads the provider from the prefix of `model` (the text before the first `/`) and tells OpenCode to use `OPENCODE_API_KEY` for that provider:

```yaml
# .github/openbot.yml
model: openai/gpt-5
```

```yaml
# workflow
env:
  OPENCODE_API_KEY: ${{ secrets.OPENCODE_API_KEY }}   # holds your OpenAI key
```

Precedence:

1. If the provider's native variable (for example `OPENAI_API_KEY`) is set and non-empty, OpenCode uses it and `OPENCODE_API_KEY` is ignored for that provider.
2. Otherwise, if `OPENCODE_API_KEY` is set, it is used for the model's provider.
3. For `opencode/*` (OpenCode Zen) models, `OPENCODE_API_KEY` is already the native key.

To derive the native variable name, openbot upper-cases the provider id, replaces non-alphanumerics with `_`, and appends `_API_KEY`. `nvidia` becomes `NVIDIA_API_KEY`.

### Providers that need more than a key

Some providers also need non-secret settings such as a region or an account id (Amazon Bedrock, Azure, Cloudflare Workers AI, Vertex). List the extra variable names in the `env-vars` input and set them in `env`:

```yaml
- uses: thisisrick25/openbot/packages/action@v0
  with:
    env-vars: AWS_REGION, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY
  env:
    AWS_REGION: us-east-1
    AWS_ACCESS_KEY_ID: ${{ secrets.AWS_ACCESS_KEY_ID }}
    AWS_SECRET_ACCESS_KEY: ${{ secrets.AWS_SECRET_ACCESS_KEY }}
```

Custom provider definitions (your own base URL and so on) are not supported in `.github/openbot.yml` yet. Any provider in the catalog works.

---

## Repository configuration (`.github/openbot.yml`)

openbot reads its configuration from the repository's **trusted** branch, never from the pull request:

- **Action:** the default branch.
- **App:** the PR's base branch for PR commands, the default branch for issue commands.

So a pull request can't change the model, turn on modes, or raise limits for itself.

If the file is missing or invalid (bad YAML or a schema violation), the defaults apply. Unknown keys are dropped.

```yaml
# .github/openbot.yml — all fields optional except model (required by the Action)

model: anthropic/claude-sonnet-4-5   # provider/model, passed to `opencode run --model`

modes:
  review: true        # /review
  oc: true            # /oc <prompt>
  auto_review: false  # reserved: automatic review on PR events (not implemented yet)
  triage: false       # reserved: issue triage (not implemented yet)
  act: false          # reserved: write actions (not implemented yet)

max_runs_per_day: 20      # per-repo daily run budget (App only; resets 00:00 UTC)
max_diff_bytes: 100000    # larger diffs are truncated and the agent is told so

auto_review_on: [opened]      # reserved for auto_review
triage_label_allowlist: []    # reserved for triage
```

| Field | Default | Notes |
| --- | --- | --- |
| `model` | `""` | Required for the Action. With the App, an empty model falls back to OpenCode's default, which you probably don't want. |
| `modes.review` | `true` | |
| `modes.oc` | `true` | |
| `modes.auto_review`, `modes.triage`, `modes.act` | `false` | Reserved for later phases. |
| `max_runs_per_day` | `20` | Enforced by the App. |
| `max_diff_bytes` | `100000` | Applies to the diff embedded in the prompt. The agent can still read files from the checkout. |
| `auto_review_on` | `["opened"]` | Reserved. |
| `triage_label_allowlist` | `[]` | Reserved. |

---

## What a review looks like

`/review` asks the model for structured findings rather than free text. openbot validates the findings, then lays out the review itself.

**What the model is told to do**

- Look for real problems: bugs, security issues, data loss, broken edge cases, concurrency issues, breaking API changes, missing error handling.
- Read the surrounding code in the checkout (with OpenCode's `read`, `grep`, `glob` and `list` tools) and check every finding against the actual code before reporting it.
- Leave out anything CI already catches (build and type errors, lint, formatting, failing tests), pure style preferences, and doc nits.
- Don't praise the change, restate what it does, or summarize the diff.
- Report at most 10 findings, and end the reply with one fenced JSON block:

```json
{
  "summary": "One or two sentences on the overall state of the change.",
  "findings": [
    {
      "path": "src/server.ts",
      "line": 42,
      "severity": "blocking",
      "title": "Request body is parsed before signature verification",
      "body": "Why this is a problem and what to do.",
      "evidence": "Concrete trace: input X reaches Y at line 42 without Z.",
      "suggestion": "  const payload = verify(req.rawBody);"
    }
  ]
}
```

**Severities**

| Severity | Meaning | Where it appears |
| --- | --- | --- |
| `blocking` | Must fix before merge. Requires `evidence`; without it the finding is downgraded to `warning`. | Inline comment |
| `warning` | Likely bug or risk worth fixing. | Inline comment |
| `suggestion` | Optional improvement. | Summary, under "Other findings" |
| `question` | Something the reviewer couldn't determine. At most one is kept. | Summary, under "Other findings" |

Common aliases are mapped automatically: `critical`/`high` become `blocking`, `medium` becomes `warning`, and `low`/`nit`/`info` become `suggestion`.

**How openbot posts it**

- The **verdict line** comes from the findings in code, not from the model: `**LGTM** — no issues found.` or `**Review:** 3 findings (1 blocking, 1 warning, 1 suggestion).`
- Below it come the model's summary, then **Findings outside the diff**, then **Other findings**.
- `blocking` and `warning` findings become **inline review comments** pinned to the reviewed head commit. Each one starts with a tag such as `**[BLOCKING]**`.
- If a finding's line isn't part of the diff, openbot moves the comment to the nearest commentable line within 5 lines and notes the original line. If nothing is that close, the finding is listed under "Findings outside the diff".
- A `suggestion` code block is attached only when the comment lands on the exact line, so GitHub's "apply suggestion" never patches the wrong line.
- The `suggestion` text must also be able to replace that line: a single line of code with the line's indentation. A suggestion written as a sentence is shown as plain text under "Suggested fix", and multi-line or differently indented code as a plain code block, so neither gets an "apply" button.
- Minor findings in test files are dropped. Blocking issues and warnings in tests are kept.
- If GitHub rejects the inline comments (HTTP 422, for example because the PR moved on), openbot reposts the review with every finding in the body.
- If the model doesn't return valid JSON, openbot posts its text reply as a plain review, so you still get output.

Every post ends with a footer like:

```
openbot · review · anthropic/claude-sonnet-4-5 · 41s · triggered by @alice · run `…`
```

**`/oc` replies** are told to answer directly and concisely, cite `path:line` where relevant, say plainly when they're unsure, and skip closing offers of further help.

---

## GitHub Action reference

`uses: thisisrick25/openbot/packages/action@<ref>`

`<ref>` can be `v0` (the latest 0.x release), an exact release tag such as `v0.2.0`, a commit SHA, or `main` (unreleased changes).

The Action is a composite action. It:

1. Installs the pinned OpenCode CLI (currently **2.6.1**) with a checksum-verified install script.
2. Runs the bundled `dist/index.js` with `GITHUB_TOKEN` and the event payload.

### Inputs

| Input | Default | Description |
| --- | --- | --- |
| `env-vars` | `""` | Extra environment variable **names** (comma or whitespace separated) to forward to the agent, on top of every `*_API_KEY`. Pass the values through `env:`. Never put secret values in inputs. |
| `app-url` | `https://openbot-token.swapnaneel06.workers.dev` | Base URL of the token-exchange service used to post as the openbot GitHub App. Set it to `""` to always post as `github-actions[bot]`, or to your own deployment's URL (see [Posting as openbot-review[bot]](#posting-as-openbot-reviewbot)). |

### Environment

| Variable | Description |
| --- | --- |
| Any `*_API_KEY` | Forwarded to the agent automatically when non-empty, e.g. `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `OPENCODE_API_KEY`. |
| Names listed in `env-vars` | Forwarded as well. |
| `GITHUB_*`, `ACTIONS_*`, `RUNNER_*` | **Never** forwarded, even if listed. |

### Required permissions

```yaml
permissions:
  contents: read
  issues: write
  pull-requests: write
  id-token: write   # optional, only needed to post as openbot-review[bot]
```

### Posting as openbot-review[bot]

<img src="assets/bot-profile.png" alt="openbot-review[bot] avatar" width="64" align="right">

Install the App from [github.com/apps/openbot-review](https://github.com/apps/openbot-review).

GitHub sets a comment's author from the token that posted it. The workflow's `GITHUB_TOKEN` belongs to `github-actions[bot]`. If you want replies from `openbot-review[bot]`, the Action has to post with a token for the openbot GitHub App.

The Action gets that token without holding the App's private key:

1. The workflow requests a GitHub OIDC token (audience `openbot`). This requires `id-token: write`.
2. The Action sends it to the token-exchange service (`packages/token-exchange`, a Cloudflare Worker) at `POST <app-url>/token`.
3. The service checks the token's signature, issuer, and audience against GitHub's published keys. It reads the `repository` claim and confirms the openbot App is installed on that repository.
4. It returns an installation token scoped to **that one repository** with only `issues: write`, `pull_requests: write`, `contents: read`, and `metadata: read`. The token expires after about an hour.
5. The Action masks the token in logs and uses it for every GitHub API call in the run.

If any step fails, the Action logs the reason and falls back to `GITHUB_TOKEN`, so the run still finishes as `github-actions[bot]`. Steps fail when:

- `id-token: write` is missing,
- the App isn't installed on the repository,
- the service can't be reached, or
- `app-url` is empty.

Workflows triggered by fork pull requests can't request OIDC tokens. They always fall back.

The service stores nothing and never sees your LLM keys. It only needs the App ID and the App's private key.

#### Running your own token service

You need this if you want your own App name or don't want to depend on the hosted service.

1. Register a GitHub App with the permissions **Issues: Read & write**, **Pull requests: Read & write**, **Contents: Read-only**, and **Metadata: Read-only**. Uncheck *Webhook → Active*, because the token service doesn't need events. Generate a private key and note the App ID.
2. Deploy the Worker:

   ```bash
   cd packages/token-exchange
   npx wrangler@4 login
   npx wrangler@4 secret put APP_ID            # paste the App ID
   npx wrangler@4 secret put APP_PRIVATE_KEY < path/to/app.private-key.pem
   npx wrangler@4 deploy
   ```

   The `.pem` that GitHub downloads (PKCS#1) works as-is. `GET /healthz` should return `ok`.
3. Install the App on your repositories and set `app-url: https://<your-worker>.workers.dev` on the Action step.

### Triggers

`issue_comment` (PR conversation and issue comments) and `pull_request_review_comment` (inline review comments), type `created`. Keep the `if:` filter from the quick start so jobs only start for openbot commands.

> Comments on pull requests from forks: `issue_comment` workflows run in the context of the base repository with access to its secrets. The write-permission gate makes sure only collaborators with write access can trigger a run, and the agent can't execute code. Even so, decide whether you're comfortable running a model over untrusted fork code with your provider key.

---

## GitHub App setup

The App is a single Node 22 process. It receives webhooks, queues jobs in SQLite, enforces budgets, and stores each installation's provider keys encrypted.

### 1. Register the App

1. Go to **https://github.com/settings/apps** (or your org's *Developer settings*) → **New GitHub App**.
2. Fill in a name and a homepage URL.
3. **Webhook URL:** `https://<your-host>/`. **Webhook secret:** generate one with `openssl rand -hex 32` and keep it for `WEBHOOK_SECRET`.
4. **Repository permissions:**
   - Issues: **Read and write**
   - Pull requests: **Read and write**
   - Contents: **Read-only**
   - Metadata: Read-only (mandatory)
5. **Subscribe to events:** `Issue comment`. You can also subscribe to `Pull request` and `Issues` now; they're reserved for future auto-review and triage.
6. Create the App, note the **App ID**, and generate a **private key** (`.pem`).
7. Install the App on the repositories you want.

### 2. Configure the server

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `APP_ID` | yes | | GitHub App id. |
| `PRIVATE_KEY` | yes | | PEM contents. Literal `\n` sequences are unescaped. |
| `WEBHOOK_SECRET` | yes | | Webhook secret from step 3. |
| `ENCRYPTION_KEY` | yes | | Passphrase used to encrypt stored provider keys (AES-256-GCM, key derived with scrypt). |
| `DB_PATH` | | `./openbot.db` | SQLite database. Put it on a persistent volume. |
| `OPENCODE_BIN` | | `opencode` | Path to the OpenCode CLI. |
| `OPENCODE_VERSION` | | `2.6.1` | Expected CLI version. |
| `JOB_TIMEOUT_MS` | | `900000` | Agent timeout (15 min). Jobs stuck longer than 4× this are requeued at boot. |
| `CONCURRENCY_PER_INSTALL` | | `1` | Parallel jobs per installation. |
| `INSTALL_BUDGET_PER_DAY` | | `50` | Runs per installation per UTC day. |
| `PORT` | | `3000` | HTTP port. |

The operator installs the OpenCode CLI (pinned version, checksum-verified) and `git` on the host.

### 3. Store provider keys

Provider keys are stored per installation, encrypted in SQLite. Any variable names are accepted, for example `{ "ANTHROPIC_API_KEY": "..." }` or `{ "OPENCODE_API_KEY": "..." }`, and the [universal key](#option-b-the-universal-key-opencode_api_key) rules apply. There's no admin UI yet; seed keys with `Store.setProviderEnv(installationId, env)` from `packages/app`.

### 4. Run it

```bash
pnpm install
pnpm build
node packages/app/dist/index.js
```

Endpoints:

| Method & path | Purpose |
| --- | --- |
| `POST /` | GitHub webhooks (signature-verified). |
| `GET /healthz` | Returns `200 ok`. |
| `GET /setup`, `GET /` | Post-install landing pages. |

Deploy it behind TLS as a single process. Budgets reset at 00:00 UTC.

---

## How a run works

1. **Receive.** The Action reads the event payload. The App verifies the webhook signature.
2. **Filter.** Bot authors and non-commands are ignored, and the command is parsed.
3. **Write gate.** The commenter must have admin, maintain or write permission.
4. **Config.** `.github/openbot.yml` is loaded from the trusted branch. Disabled modes stop here silently. The Action also stops here, with guidance, if `model` is missing.
5. **Budgets (App).** The installation and per-repo daily budgets are checked. When a budget runs out, openbot replies once per day.
6. **Queue (App).** The job is stored in SQLite and processed FIFO per installation. Interrupted jobs are requeued at boot.
7. **Workspace.** For PRs, openbot makes a shallow clone of the base repository, fetches `refs/pull/N/head`, checks out the exact head SHA, and removes symlinks. Issues get an empty workspace.
8. **Prompt.** openbot builds the prompt from PR metadata, comments, and the diff (capped at `max_diff_bytes`, with a truncation note), plus the review or `/oc` instructions. Everything taken from GitHub is marked as untrusted data.
9. **Agent.** It runs `opencode run --model <model> --standalone --format json <prompt>` in a hardened environment (see below), and kills the agent at the timeout.
10. **Parse and sanitize.** openbot reads the JSON event stream and takes the final assistant message. If it contains a provider key verbatim, the job fails. Anything that looks like a secret is replaced with `[REDACTED]`.
11. **Post.** `/review` gets a structured review with inline comments (or the plain-text fallback), and the placeholder is deleted. For `/oc` the placeholder is edited into the answer. See [How openbot replies](#how-openbot-replies).
12. **On failure.** The placeholder is edited into a short failure notice (see below) and the command gets a 😕 reaction. The Action also fails the workflow. The App logs the failure and marks the job failed.

The 👍 reaction and the placeholder are posted when the run starts, just before step 7. With the App that is when the queued job is picked up.

---

## Security model

- **Read-only agent.** The inline OpenCode config denies `bash`, `edit`, `write` and `webfetch`. The agent can only read the workspace.
- **Isolated config.** `OPENCODE_PURE=1`, `OPENCODE_DISABLE_PROJECT_CONFIG=1` and `OPENCODE_DISABLE_EXTERNAL_SKILLS=1` stop a PR from shipping its own OpenCode config, agents, plugins or skills. openbot's inline config is applied last.
- **Minimal environment.** The agent gets only `PATH`, `HOME`, `LANG`, `TMPDIR`, `SYSTEMROOT`, the forwarded provider variables, and the hardening flags. Nothing starting with `GITHUB` reaches it, including the GitHub token.
- **Trusted config.** `.github/openbot.yml` is never read from the PR head.
- **Untrusted input.** PR titles, bodies, comments and diffs are fenced and labelled as untrusted data in the prompt.
- **Output sanitizing.** Every reply is scanned before posting. Failure notices never include raw provider error messages, because those sometimes echo part of the key.
- **Permission gate.** Only collaborators with write access can trigger runs.

---

## Failures and troubleshooting

When a run fails, openbot replaces its placeholder with a short notice and adds a 😕 reaction to your command. With the Action the notice links to the workflow run. For example:

> openbot couldn't complete this request (`model_unavailable`): the configured model is unavailable at the provider; try a different `model` in `.github/openbot.yml`
>
> See the [workflow run](…) for details.

| Category | Usual cause | Fix |
| --- | --- | --- |
| `provider_auth_or_access` | Missing or wrong key (401/403). | Check the secret name and value, and that it's passed in `env:`. Remember the [precedence rules](#option-b-the-universal-key-opencode_api_key). |
| `provider_rate_limit` | Provider throttling or quota (429). | Retry later or raise your quota. |
| `model_unavailable` | Unknown model id, end-of-life model (410), or the provider reports it as degraded. | Fix `model`. Run `opencode models` to list valid ids. |
| `invalid_request` | The provider rejected the request (400/422). | Usually a provider/model mismatch. Try another model. |
| `network` | DNS failures, connection resets. | Retry. |
| `unknown` | The agent exited nonzero for an unrecognised reason. | Read the workflow log. |
| `internal_error` | Anything else, e.g. the agent hit the job timeout, the clone failed, or the sanitizer blocked the output. | Read the workflow log. |

Other checks:

- **No reply at all.** Check that the workflow's `if:` matched, that the commenter has write access, that the mode is enabled, and that the job has `issues: write` and `pull-requests: write`.
- **"set `model:`" reply.** Add `model: provider/model` to `.github/openbot.yml` on the default branch. Changes on a PR branch are ignored by design.
- **Review without inline comments.** Either all findings were minor (suggestions and questions go in the summary), the lines were too far from the diff, or GitHub rejected the comments and openbot fell back to the body.
- **Reproduce locally.** Export your key and run `opencode run --model <model> --format json "say ok"` to check that the model and key work.

---

## Development

Requirements: Node 22 and pnpm (via corepack; the version is pinned in `package.json`).

```bash
corepack enable
pnpm install
pnpm -r test                       # all packages (vitest)
pnpm -r exec tsc --noEmit -p .     # typecheck
pnpm build                         # build everything
```

**Rebuilding the Action bundle.** `packages/action/dist/index.js` is committed because composite actions run it directly. Rebuild it after any change to `core` or `action`, and build core first:

```bash
pnpm --filter @openbot/core build
pnpm --filter ./packages/action build
```

**Releasing.** Commits on `main` follow [Conventional Commits](https://www.conventionalcommits.org). [Release Please](https://github.com/googleapis/release-please) keeps a release PR open that collects them. Merging it sets the new version in every `package.json`, updates `CHANGELOG.md`, tags `vX.Y.Z`, publishes a GitHub Release and moves the `v0` tag. Rebuild the Action bundle before you merge it, because the tag ships whatever `dist/index.js` is committed.

**Running the App locally:**

```bash
export APP_ID=... PRIVATE_KEY="$(cat app.pem)" WEBHOOK_SECRET=... ENCRYPTION_KEY=...
pnpm --filter @openbot/app dev     # tsx watch
```

Use a tunnel (smee.io, ngrok, cloudflared) so GitHub can reach your local port. See `docs/smoke-test-p1.md` for a manual end-to-end checklist.

---

## Repository layout

```
packages/
  core/      Shared engine: command parsing, config schema, prompts, workspace prep,
             OpenCode runner, event parsing, review findings + diff-line mapping,
             sanitizer, GitHub posting.
    src/commands.ts          slash-command parser
    src/config/              .github/openbot.yml schema + loader
    src/prompts/             review.ts (/review) and oc.ts (/oc) prompt builders
    src/runner/config.ts     inline OpenCode config, universal key, hardened env
    src/engine.ts            runReadJob: workspace → agent → parse → sanitize → post
    src/review/findings.ts   parse/normalize findings, verdict line, review rendering
    src/review/diff-lines.ts commentable lines from unified diffs
    src/poster/post.ts       PR reviews (with inline comments) and issue comments
    src/poster/reply.ts      reaction, placeholder, quoted or threaded reply to the command
    src/poster/failure.ts    failure notice posted on errors
  action/    Composite GitHub Action (action.yml, src/, committed dist/index.js)
    src/provider-env.ts      which env vars are forwarded to the agent
    src/failure.ts           link to the workflow run
    src/app-token.ts         OIDC → openbot App token exchange, GITHUB_TOKEN fallback
  token-exchange/  Cloudflare Worker: GitHub OIDC token → repo-scoped App token
  app/       GitHub App webhook server: SQLite store, queue, budgets, encrypted keys
docs/        Design spec, phase plans, smoke test
.github/     This repo's own openbot workflow and config
```

Design background lives in `docs/superpowers/specs/2026-12-17-openbot-design.md`.
