/**
 * @openbot/app entry point (Task 15 wiring): boot the dependency graph, load
 * the Probot app, recover orphaned jobs, and serve webhooks plus the
 * health/landing/setup pages via `createServer` (node:http + probot's
 * webhook middleware).
 *
 * Boot sequence (must match `createApp.ts#main` semantics; review C3):
 * 1. `depsFromEnv()` — fails fast on missing `APP_ID`/`PRIVATE_KEY`/
 *    `WEBHOOK_SECRET`/`ENCRYPTION_KEY`, opens SQLite, wires the queue and
 *    engine.
 * 2. `createProbot()` + `await probot.load(createApp(deps))` — MUST precede
 *    recovery: the dispatch's `getInstallationOctokit` is only bound inside
 *    the appFn that `load()` executes. Recovering/pumping before `load()`
 *    would dispatch pending jobs against the unbound stub and mark every
 *    one of them `failed` (data loss instead of recovery). Awaiting `load()`
 *    also guarantees handlers are registered before the port is bound
 *    (review I5 — early webhooks would otherwise hit zero handlers).
 * 3. `queue.recoverStuck(4 * JOB_TIMEOUT_MS)` + `queue.pump()` — requeue jobs
 *    orphaned by a previous crash, then start whatever fits under the
 *    per-install caps.
 * 4. `await createServer({ probot, log })` serves `GET /healthz`, `GET /`
 *    (landing), `GET /setup`, and delegates `POST /` webhooks to probot's
 *    middleware on `PORT` (default 3000).
 *
 * Note: `createApp.ts#main` remains the alternative bootstrap that serves via
 * probot's own `run()`; this entry point supersedes it for serving because
 * the P1 plan's Task 15 routes (`/healthz`, `/`, `/setup`) live on the custom
 * `createServer` server, not on probot's built-in server.
 *
 * This module is a pure entry point with import-time side effects (it starts
 * the service). Top-level await is fine here (ESM). Tests import
 * `createServer` and `createApp` directly instead.
 */
import { createProbot } from "probot";

import { createApp, depsFromEnv } from "./createApp.js";
import { createServer } from "./server.js";

const deps = depsFromEnv();

// Load first (binds getInstallationOctokit, registers handlers), then
// recover + pump, then serve — see the boot-sequence note above.
const probot = createProbot();
await probot.load(createApp(deps));

deps.queue.recoverStuck(4 * deps.jobTimeoutMs);
deps.queue.pump();

// `PORT` is consumed by the server here (probot's `run()` is not used); same
// parse rules as `depsFromEnv` (non-numeric or < 1 → default 3000).
const parsedPort = Number.parseInt(process.env.PORT ?? "", 10);
const port = Number.isInteger(parsedPort) && parsedPort > 0 ? parsedPort : 3000;

const server = await createServer({ probot, log: deps.log });
server.listen(port, () => {
  deps.log.info({ port }, "openbot listening for webhooks");
});
