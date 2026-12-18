/**
 * Task 15 tests: the HTTP server (`createServer`) — health check, landing
 * page, setup page, and the fallback/probot-middleware delegation.
 *
 * A real Probot instance is constructed with a throwaway generated RSA key so
 * `probot.getNodeMiddleware({ path: "/" })` gets the object type it expects;
 * the tests only exercise the plain GET routes and the 404 fallback, never
 * GitHub traffic. `createServer` is async (it awaits the probot middleware),
 * so `beforeAll` awaits it before binding the port.
 */
import { generateKeyPairSync } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

import pino from "pino";
import { Probot } from "probot";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createServer } from "../src/server.js";

/** Build a Probot whose credentials never leave the test process. */
function makeProbot(): Probot {
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  return new Probot({ appId: 1, privateKey, secret: "test-webhook-secret" });
}

let baseUrl = "http://127.0.0.1:0";
let server: Server | null = null;

beforeAll(async () => {
  server = await createServer({ probot: makeProbot(), log: pino({ level: "silent" }) });
  await new Promise<void>((resolve, reject) => {
    server?.once("listening", resolve);
    server?.once("error", reject);
    server?.listen(0, "127.0.0.1");
  });
  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  if (server !== null) {
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    server = null;
  }
});

describe("createServer", () => {
  it("GET /healthz returns 200 ok", async () => {
    const res = await fetch(`${baseUrl}/healthz`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok");
  });

  it("GET / returns the landing page with the project name", async () => {
    const res = await fetch(`${baseUrl}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    const body = await res.text();
    expect(body).toContain("openbot");
    expect(body).toContain("/review");
  });

  it("GET /setup lists permissions, webhook events, and env vars", async () => {
    const res = await fetch(`${baseUrl}/setup`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    const body = await res.text();
    // Permissions table (plan-exact wording).
    expect(body).toContain("Issues");
    expect(body).toContain("Pull requests");
    expect(body).toContain("Read &amp; write");
    expect(body).toContain("Read-only");
    // Webhook events.
    expect(body).toContain("issue_comment");
    expect(body).toContain("pull_request");
    expect(body).toContain("issues");
    // Env var table: names and plan defaults.
    expect(body).toContain("APP_ID");
    expect(body).toContain("PRIVATE_KEY");
    expect(body).toContain("WEBHOOK_SECRET");
    expect(body).toContain("ENCRYPTION_KEY");
    expect(body).toContain("DB_PATH");
    expect(body).toContain("OPENCODE_BIN");
    expect(body).toContain("OPENCODE_VERSION");
    expect(body).toContain("JOB_TIMEOUT_MS");
    expect(body).toContain("900000");
    expect(body).toContain("CONCURRENCY_PER_INSTALL");
    expect(body).toContain("INSTALL_BUDGET_PER_DAY");
    expect(body).toContain("PORT");
  });

  it("GET /unknown-path falls through to the 404 fallback", async () => {
    const res = await fetch(`${baseUrl}/nope`);
    expect(res.status).toBe(404);
    expect(await res.text()).toContain("not found");
  });
});
