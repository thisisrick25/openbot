import { describe, expect, it } from "vitest";

import { resolveToken } from "../src/app-token.js";

const baseEnv = {
  GITHUB_TOKEN: "ghs_workflow",
  OPENBOT_APP_URL: "https://openbot-token.example.workers.dev/",
  ACTIONS_ID_TOKEN_REQUEST_URL: "https://pipelines.actions.example/idtoken?api-version=2.0",
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: "req-token",
};

function fakeFetch(routes: Record<string, () => Response>) {
  const calls: Array<{ url: string; auth: string | null; method: string }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, auth: new Headers(init?.headers).get("authorization"), method: init?.method ?? "GET" });
    const key = Object.keys(routes).find((prefix) => url.startsWith(prefix));
    if (key === undefined) throw new Error(`unexpected fetch ${url}`);
    return routes[key]!();
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const oidcOk = () => Response.json({ value: "oidc-jwt" });

describe("resolveToken", () => {
  it("exchanges the OIDC token for an App token and masks it", async () => {
    const logs: string[] = [];
    const { fetchImpl, calls } = fakeFetch({
      "https://pipelines.actions.example/idtoken": oidcOk,
      "https://openbot-token.example.workers.dev/token": () => Response.json({ token: "ghs_app" }),
    });

    const result = await resolveToken(baseEnv, { fetch: fetchImpl, log: (m) => logs.push(m) });

    expect(result).toEqual({ token: "ghs_app", source: "app" });
    expect(new URL(calls[0]!.url).searchParams.get("audience")).toBe("openbot");
    expect(new URL(calls[0]!.url).searchParams.get("api-version")).toBe("2.0");
    expect(calls[0]!.auth).toBe("Bearer req-token");
    expect(calls[1]).toMatchObject({ method: "POST", auth: "Bearer oidc-jwt" });
    expect(logs).toContain("::add-mask::ghs_app");
  });

  it("falls back to GITHUB_TOKEN when id-token permission is missing", async () => {
    const logs: string[] = [];
    const { fetchImpl, calls } = fakeFetch({});
    const env = { ...baseEnv, ACTIONS_ID_TOKEN_REQUEST_URL: undefined, ACTIONS_ID_TOKEN_REQUEST_TOKEN: undefined };

    const result = await resolveToken(env, { fetch: fetchImpl, log: (m) => logs.push(m) });

    expect(result).toEqual({ token: "ghs_workflow", source: "workflow" });
    expect(calls).toHaveLength(0);
    expect(logs.join("\n")).toContain("id-token: write");
  });

  it("falls back when app-url is empty", async () => {
    const { fetchImpl, calls } = fakeFetch({});
    const result = await resolveToken({ ...baseEnv, OPENBOT_APP_URL: " " }, { fetch: fetchImpl, log: () => {} });
    expect(result.source).toBe("workflow");
    expect(calls).toHaveLength(0);
  });

  it("falls back with the service's reason when the App is not installed", async () => {
    const logs: string[] = [];
    const { fetchImpl } = fakeFetch({
      "https://pipelines.actions.example/idtoken": oidcOk,
      "https://openbot-token.example.workers.dev/token": () =>
        Response.json({ error: "the openbot GitHub App is not installed on acme/widgets" }, { status: 404 }),
    });

    const result = await resolveToken(baseEnv, { fetch: fetchImpl, log: (m) => logs.push(m) });

    expect(result).toEqual({ token: "ghs_workflow", source: "workflow" });
    expect(logs.join("\n")).toContain("404: the openbot GitHub App is not installed");
  });

  it("falls back when the token service is unreachable", async () => {
    const { fetchImpl } = fakeFetch({
      "https://pipelines.actions.example/idtoken": oidcOk,
      "https://openbot-token.example.workers.dev/token": () => {
        throw new TypeError("fetch failed");
      },
    });
    const result = await resolveToken(baseEnv, { fetch: fetchImpl, log: () => {} });
    expect(result.source).toBe("workflow");
  });
});
