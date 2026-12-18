/**
 * HTTP server for @openbot/app: health check, landing page, setup page, and
 * the Probot webhook middleware.
 *
 * - `GET /healthz` → `200` with body `ok` (liveness for supervisors).
 * - `GET /`        → landing HTML (what openbot is, links to /setup).
 * - `GET /setup`   → HTML tables of the required GitHub App permissions, the
 *   webhook events openbot subscribes to, and every environment variable
 *   (exact names and defaults from the P1 plan / `depsFromEnv`).
 * - Everything else — notably `POST /` webhooks — is delegated to probot's
 *   webhook middleware (`probot.getNodeMiddleware({ path: "/" })`); whatever
 *   it does not handle falls through to the `next` callback, which answers
 *   `404 not found`.
 *
 * The module is intentionally small and static: the pages carry no user
 * input, so all HTML is fixed text. `createServer(deps)` only BUILDS the
 * `node:http` server; the caller (`src/index.ts`) binds the port so tests can
 * `listen(0)` instead.
 */
import { createServer as createHttpServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";

import type { Logger } from "pino";
import type { Probot } from "probot";

import { OPENCODE_DEFAULT_VERSION } from "@openbot/core";

/** Deps for {@link createServer}: a loaded Probot instance and the app logger. */
export interface ServerDeps {
  /** Loaded Probot (webhook signature verification + event routing). */
  probot: Probot;
  /** App logger; used only for unexpected middleware failures. */
  log: Logger;
}

/**
 * Shape of probot's webhook middleware (`getNodeMiddleware` returns probot
 * 14's `createNodeMiddleware` result), kept structural so minor signature
 * drift across probot 14 patch releases surfaces at the cast in
 * {@link createServer} instead of in the request handler below.
 */
type WebhookMiddleware = (
  request: IncomingMessage,
  response: ServerResponse,
  next: () => void,
) => void | Promise<void>;

/** Write a complete response with a status, content type, and body. */
function send(res: ServerResponse, status: number, contentType: string, body: string): void {
  res.statusCode = status;
  res.setHeader("Content-Type", contentType);
  res.end(body);
}

const LANDING_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>openbot</title>
</head>
<body>
<h1>openbot</h1>
<p>
  A GitHub App that posts sanitized, read-only OpenCode reviews for
  <code>/review</code> and <code>/oc &lt;prompt&gt;</code> comments on pull
  requests (and <code>/oc</code> on plain issues).
</p>
<ul>
  <li><a href="/setup">Setup</a> &mdash; required permissions, webhook events, and environment variables</li>
  <li><a href="/healthz">/healthz</a> &mdash; health check</li>
</ul>
<p>GitHub delivers webhooks as <code>POST /</code> on this host.</p>
</body>
</html>
`;

const SETUP_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>openbot &mdash; setup</title>
</head>
<body>
<h1>openbot setup</h1>
<p>Everything the GitHub App and the service need. See the repository README for the full registration walkthrough.</p>

<h2>Required GitHub App permissions</h2>
<table border="1">
  <thead>
    <tr><th>Permission</th><th>Access</th><th>Used for</th></tr>
  </thead>
  <tbody>
    <tr>
      <td>Issues</td>
      <td>Read &amp; write</td>
      <td>Posting reply comments on issues and pull requests</td>
    </tr>
    <tr>
      <td>Pull requests</td>
      <td>Read &amp; write</td>
      <td>Posting review comments (always the <code>COMMENT</code> event, never approve/request changes)</td>
    </tr>
    <tr>
      <td>Contents</td>
      <td>Read-only</td>
      <td>Cloning the repository and reading <code>.github/openbot.yml</code></td>
    </tr>
  </tbody>
</table>

<h2>Webhook events</h2>
<table border="1">
  <thead>
    <tr><th>Event</th><th>Used for</th></tr>
  </thead>
  <tbody>
    <tr>
      <td><code>issue_comment</code></td>
      <td><code>/review</code> and <code>/oc</code> triggers on pull requests and issues</td>
    </tr>
    <tr>
      <td><code>pull_request</code></td>
      <td>Registered for future auto-review (no-op in P1)</td>
    </tr>
    <tr>
      <td><code>issues</code></td>
      <td>Registered for future triage (no-op in P1)</td>
    </tr>
  </tbody>
</table>

<h2>Environment variables</h2>
<table border="1">
  <thead>
    <tr><th>Name</th><th>Required</th><th>Default</th><th>Meaning</th></tr>
  </thead>
  <tbody>
    <tr><td><code>APP_ID</code></td><td>yes</td><td>&mdash;</td><td>GitHub App ID</td></tr>
    <tr><td><code>PRIVATE_KEY</code></td><td>yes</td><td>&mdash;</td><td>GitHub App private key (PEM; <code>\\n</code> escapes are unescaped once at boot)</td></tr>
    <tr><td><code>WEBHOOK_SECRET</code></td><td>yes</td><td>&mdash;</td><td>Webhook signature secret (openbot refuses to start without it; probot 14 would otherwise fall back to a development default secret)</td></tr>
    <tr><td><code>ENCRYPTION_KEY</code></td><td>yes</td><td>&mdash;</td><td>Secret from which the AES-256-GCM key for stored provider keys is derived (scrypt)</td></tr>
    <tr><td><code>DB_PATH</code></td><td>no</td><td><code>./openbot.db</code></td><td>SQLite database file path</td></tr>
    <tr><td><code>OPENCODE_BIN</code></td><td>no</td><td><code>opencode</code></td><td>OpenCode CLI executable the engine spawns</td></tr>
    <tr><td><code>OPENCODE_VERSION</code></td><td>no</td><td><code>${OPENCODE_DEFAULT_VERSION}</code></td><td>Pinned OpenCode CLI version recorded for runs</td></tr>
    <tr><td><code>JOB_TIMEOUT_MS</code></td><td>no</td><td><code>900000</code></td><td>Job deadline in ms (15 minutes); boot recovery uses 4&times; this</td></tr>
    <tr><td><code>CONCURRENCY_PER_INSTALL</code></td><td>no</td><td><code>1</code></td><td>Max concurrent jobs per installation</td></tr>
    <tr><td><code>INSTALL_BUDGET_PER_DAY</code></td><td>no</td><td><code>50</code></td><td>Install-level daily run cap</td></tr>
    <tr><td><code>PORT</code></td><td>no</td><td><code>3000</code></td><td>HTTP listen port</td></tr>
  </tbody>
</table>

<h2>Trigger gate</h2>
<p>
  A <code>/review</code> or <code>/oc</code> comment only starts a run when its
  author has admin, maintain, or write access on the repository. Runs count
  against per-repo and per-installation daily budgets; when the installation
  budget is exhausted, openbot replies at most once per issue or pull request
  per UTC day.
</p>
</body>
</html>
`;

/**
 * Build the HTTP server. The three GET routes above are served directly;
 * every other request is handed to probot's webhook middleware. When the
 * middleware does not respond (its `next` callback runs), the fallback
 * answers `404 not found`; an unexpected middleware rejection answers `500`.
 *
 * Probot 14: the middleware comes from the instance method
 * `probot.getNodeMiddleware()` (async), NOT the module-level
 * `createNodeMiddleware(probot)` (the probot 13 shape — that call treats the
 * `Probot` instance as an `ApplicationFunction` and crashes). `path: "/"` is
 * passed explicitly because probot 14's default webhook path is
 * `/api/github/webhooks`, while the README/plan contract is `POST /` on this
 * host. Awaiting it here is also what guarantees handlers are registered
 * before the caller binds the port (`await createServer(...)` in the boot
 * chain, review findings C2/I5).
 */
export async function createServer(deps: ServerDeps): Promise<Server> {
  const webhookMiddleware = (await deps.probot.getNodeMiddleware({
    path: "/",
  })) as WebhookMiddleware;

  return createHttpServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    const path = url.pathname;
    const isGet = request.method === "GET";

    if (isGet && path === "/healthz") {
      send(response, 200, "text/plain; charset=utf-8", "ok");
      return;
    }
    if (isGet && path === "/") {
      send(response, 200, "text/html; charset=utf-8", LANDING_HTML);
      return;
    }
    if (isGet && path === "/setup") {
      send(response, 200, "text/html; charset=utf-8", SETUP_HTML);
      return;
    }

    // Everything else — notably `POST /` webhooks — is probot's job.
    void Promise.resolve(
      webhookMiddleware(request, response, () => {
        if (!response.writableEnded) {
          send(response, 404, "text/plain; charset=utf-8", "not found\n");
        }
      }),
    ).catch((err: unknown) => {
      deps.log.error({ err }, "webhook middleware error");
      if (!response.writableEnded) {
        send(response, 500, "text/plain; charset=utf-8", "internal server error\n");
      }
    });
  });
}
