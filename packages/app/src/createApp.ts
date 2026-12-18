/**
 * Probot app factory, production dependency graph, and bootstrap.
 *
 * - {@link depsFromEnv} builds the full {@link BootDeps} graph from the
 *   environment: SQLite store (encrypted provider keys), budgets, the
 *   persistent queue wired to the real engine (`runReadJob` from
 *   `@openbot/core`), and GitHub App installation auth via
 *   `createAppAuth` (`APP_ID`/`PRIVATE_KEY`).
 * - {@link createApp} is the Probot application function: it registers the
 *   `issue_comment.created` handler plus the P3 no-op event registrations,
 *   and binds probot's installation-Octokit provider for the queue dispatch.
 * - {@link main} is the bootstrap: it hands the app to probot's `run` and
 *   requeues jobs orphaned by a previous crash (`recoverStuck(4 *
 *   JOB_TIMEOUT_MS)`, then `pump()`) inside the appFn — i.e. after
 *   `probot.load()` has bound the installation-Octokit provider and before
 *   webhooks are served (review C3 boot order).
 *
 * Bootstrap note: `packages/app/src/index.ts` is the primary entry point
 * (custom `createServer` + explicit `load → recoverStuck → pump → listen`);
 * `main` here is the alternative bootstrap serving via probot's own `run()`
 * with the same ordering guarantees.
 *
 * Security invariants:
 * - Installation tokens are minted per use and handed only to the engine
 *   (`ReadJobInput.installationToken`, clone auth) — never logged, never
 *   placed into any agent environment.
 * - `PRIVATE_KEY` may carry escaped newlines (`\\n` as seen in base64 config
 *   values); they are unescaped once here, probot-style.
 * - Missing required env (`APP_ID`, `PRIVATE_KEY`, `WEBHOOK_SECRET`,
 *   `ENCRYPTION_KEY`) fails fast at boot with a clear message instead of
 *   misconfiguring the service. `WEBHOOK_SECRET` is required because probot
 *   14 silently falls back to a development default secret when it is unset
 *   — signature verification would then reject every real delivery with an
 *   opaque 400 (review I3).
 */
import { createAppAuth } from "@octokit/auth-app";
import {
  OPENCODE_DEFAULT_VERSION,
  checkWriteAccess,
  loadRepoConfig,
  makeLogger,
  parseCommand,
  runReadJob,
} from "@openbot/core";
import type { OctokitLike } from "@openbot/core";
import type { Probot } from "probot";
import { run } from "probot";

import { createDispatch, createHandlers } from "./handlers.js";
import type { HandlerDeps } from "./handlers.js";
import { Budgets } from "./queue/budget.js";
import { JobQueue } from "./queue/queue.js";
import { loadEncryptionKey } from "./store/crypto.js";
import { openDb } from "./store/db.js";
import { Store } from "./store/settings.js";

/**
 * Production deps: everything the handlers need plus boot-only knobs.
 * `bindGetInstallationOctokit` wires the installation-Octokit provider from
 * the Probot app (probot owns the Octokit constructor; this keeps the deps
 * graph constructible before the app exists).
 */
export interface BootDeps extends HandlerDeps {
  /** Job deadline in ms (from `JOB_TIMEOUT_MS`); recovery uses 4x this. */
  jobTimeoutMs: number;
  /** Bind probot's installation-Octokit provider (called once in createApp). */
  bindGetInstallationOctokit(fn: (installId: number) => Promise<OctokitLike>): void;
}

/** Read a required, non-empty env value; throw a clear boot error otherwise. */
function requiredString(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (typeof value !== "string" || value === "") {
    throw new Error(`depsFromEnv: missing required environment variable ${name}`);
  }
  return value;
}

/** Read a positive-integer env value with a default; NaN/garbage → default. */
function intFromEnv(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (typeof raw !== "string" || raw === "") {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed < 1) {
    return fallback;
  }
  return parsed;
}

/**
 * Build the production dependency graph from the environment (Task 14 env
 * table). Reads and validates: `APP_ID`, `PRIVATE_KEY`, `WEBHOOK_SECRET`
 * (all three required — the secret is consumed by probot from the
 * environment, but a missing one must fail fast here, not degrade to
 * probot's development default), `ENCRYPTION_KEY`, `DB_PATH` (default
 * `./openbot.db`), `OPENCODE_BIN` (default `opencode`, resolved from the
 * environment again by the engine), `OPENCODE_VERSION` (default
 * `OPENCODE_DEFAULT_VERSION`), `JOB_TIMEOUT_MS` (default `900000`),
 * `CONCURRENCY_PER_INSTALL` (default `1`), `INSTALL_BUDGET_PER_DAY`
 * (default `50`), `PORT` (default `3000`, consumed by probot's `run`).
 */
export function depsFromEnv(env: NodeJS.ProcessEnv = process.env): BootDeps {
  const log = makeLogger("app");

  const appId = requiredString(env, "APP_ID");
  // GitHub App private keys are often transported with escaped newlines.
  const privateKey = requiredString(env, "PRIVATE_KEY").replaceAll("\\n", "\n");
  const encryptionKey = requiredString(env, "ENCRYPTION_KEY");
  // Required (review I3): probot 14 does NOT refuse to start without it —
  // it falls back to a development default secret, after which every real
  // webhook delivery fails signature verification with an opaque 400.
  // Fail fast here instead; probot consumes the value from the environment.
  requiredString(env, "WEBHOOK_SECRET");

  const dbPath = env.DB_PATH ?? "./openbot.db";
  const opencodeBin = env.OPENCODE_BIN ?? "opencode";
  const opencodeVersion = env.OPENCODE_VERSION ?? OPENCODE_DEFAULT_VERSION;
  const jobTimeoutMs = intFromEnv(env, "JOB_TIMEOUT_MS", 900_000);
  const concurrencyPerInstall = intFromEnv(env, "CONCURRENCY_PER_INSTALL", 1);
  const installPerDay = intFromEnv(env, "INSTALL_BUDGET_PER_DAY", 50);
  // Read for the boot log; probot's run() consumes PORT itself.
  const port = intFromEnv(env, "PORT", 3000);

  const db = openDb(dbPath);
  const store = new Store(db, loadEncryptionKey(encryptionKey));
  const budgets = new Budgets(db, { installPerDay });

  // GitHub App installation auth (tokens are minted per use, never cached
  // beyond @octokit/auth-app's internal handling, and never logged).
  const auth = createAppAuth({ appId, privateKey });
  const getInstallationToken = async (installId: number): Promise<string> => {
    const { token } = await auth({ type: "installation", installationId: installId });
    return token;
  };

  // Bound in createApp once the Probot app exists (probot owns the Octokit
  // constructor and the app credentials cache).
  let getInstallationOctokitImpl: (installId: number) => Promise<OctokitLike> = async () => {
    throw new Error("getInstallationOctokit is not bound; createApp binds it from the app");
  };

  const dispatchDeps = {
    log,
    installPerDay,
    parseCommand,
    checkWriteAccess,
    loadRepoConfig,
    runReadJob,
    store,
    budgets,
    getInstallationToken,
    getInstallationOctokit: (installId: number): Promise<OctokitLike> =>
      getInstallationOctokitImpl(installId),
    jobTimeoutMs,
  } satisfies Omit<HandlerDeps, "queue"> & { jobTimeoutMs: number };

  const queue = new JobQueue(db, {
    dispatch: createDispatch(dispatchDeps),
    concurrencyPerInstall,
  });

  const deps: BootDeps = {
    ...dispatchDeps,
    queue,
    jobTimeoutMs,
    bindGetInstallationOctokit: (fn) => {
      getInstallationOctokitImpl = fn;
    },
  };

  log.info(
    { dbPath, opencodeBin, opencodeVersion, jobTimeoutMs, concurrencyPerInstall, installPerDay, port },
    "openbot dependencies configured",
  );
  return deps;
}

/**
 * Probot application function factory: registers the `issue_comment.created`
 * handler plus the P3 no-op event registrations (real handlers arrive in P3).
 */
export function createApp(deps: BootDeps): (app: Probot) => void {
  return (app) => {
    // The queue's dispatch needs installation Octokits; probot's app builds
    // them (installation-scoped, credentials cached by probot).
    deps.bindGetInstallationOctokit(async (installId) => {
      const octokit = await app.auth(installId);
      return octokit as unknown as OctokitLike;
    });

    const handlers = createHandlers(deps);
    app.on("issue_comment.created", (context) => handlers.onIssueCommentCreated(context));

    // P3 placeholders (auto-review on pull_request, triage on issues): keep
    // the registrations pinned now; the no-ops do nothing in P1.
    app.on(["pull_request.opened", "pull_request.synchronize"], () => {});
    app.on("issues.opened", () => {});
  };
}

/**
 * Bootstrap (alternative to `src/index.ts`; review C3): serve webhooks via
 * probot's `run` (which reads `APP_ID`, `PRIVATE_KEY`, `WEBHOOK_SECRET`, and
 * `PORT` from the environment itself). The recovery window mirrors the entry
 * point: running rows older than 4x the job timeout are requeued.
 *
 * Ordering matters: `recoverStuck` + `pump` run INSIDE the application
 * function, i.e. during `run()`'s internal `probot.load(appFn)` — after
 * `createApp(deps)` has bound `getInstallationOctokit` — and before probot's
 * server starts accepting webhooks (`run()` loads the appFn first, then
 * serves). Recovering before `load()` would dispatch pending/recovered jobs
 * against the unbound stub and mark them `failed` (data loss, review C3).
 */
export async function main(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const deps = depsFromEnv(env);
  const appFn = createApp(deps);
  await run((app) => {
    // Register handlers + bind getInstallationOctokit (the load() body).
    appFn(app);
    // Only now is the dispatch's octokit provider bound; requeue orphans and
    // start what fits under the per-install caps, still pre-serve.
    deps.queue.recoverStuck(4 * deps.jobTimeoutMs);
    deps.queue.pump();
  });
}
