import { describe, expect, it } from "vitest";

import { TOKEN_PERMISSIONS, createHandler } from "../src/handler.js";
import type { HandlerDeps } from "../src/handler.js";

interface Call {
  url: string;
  method: string;
  body: unknown;
  auth: string | null;
}

function fakeGithub(responses: Record<string, Response>): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    calls.push({
      url,
      method,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      auth: headers.get("authorization"),
    });
    const res = responses[`${method} ${url}`];
    if (res === undefined) throw new Error(`unexpected ${method} ${url}`);
    return res;
  }) as typeof fetch;
  return { fetch: fetchImpl, calls };
}

const okResponses = (): Record<string, Response> => ({
  "GET https://api.github.com/repos/acme/widgets/installation": Response.json({ id: 42 }),
  "POST https://api.github.com/app/installations/42/access_tokens": Response.json(
    { token: "ghs_issued", expires_at: "2026-12-21T01:00:00Z" },
    { status: 201 },
  ),
});

function handler(overrides: Partial<HandlerDeps> = {}, responses = okResponses()) {
  const github = fakeGithub(responses);
  const handle = createHandler({
    verifyOidc: async (token) => {
      if (token !== "good-oidc") throw new Error("bad");
      return { repository: "acme/widgets" };
    },
    appJwt: async () => "app-jwt",
    fetch: github.fetch,
    ...overrides,
  });
  return { handle, calls: github.calls };
}

const tokenRequest = (auth?: string) =>
  new Request("https://openbot-token.example.workers.dev/token", {
    method: "POST",
    headers: auth === undefined ? {} : { authorization: auth },
  });

describe("token exchange handler", () => {
  it("issues a repo-scoped installation token for a valid OIDC token", async () => {
    const { handle, calls } = handler();
    const res = await handle(tokenRequest("Bearer good-oidc"));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ token: "ghs_issued", expires_at: "2026-12-21T01:00:00Z" });
    expect(calls).toHaveLength(2);
    expect(calls[0]!.auth).toBe("Bearer app-jwt");
    expect(calls[1]!.body).toEqual({ repositories: ["widgets"], permissions: TOKEN_PERMISSIONS });
  });

  it("rejects requests without a bearer token", async () => {
    const { handle, calls } = handler();
    const res = await handle(tokenRequest());
    expect(res.status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it("rejects an OIDC token that fails verification", async () => {
    const { handle, calls } = handler();
    const res = await handle(tokenRequest("Bearer forged"));
    expect(res.status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it("rejects a repository claim that is not owner/repo", async () => {
    const { handle } = handler({ verifyOidc: async () => ({ repository: "../../app" }) });
    const res = await handle(tokenRequest("Bearer good-oidc"));
    expect(res.status).toBe(401);
  });

  it("returns 404 when the App is not installed on the repository", async () => {
    const { handle, calls } = handler(
      {},
      {
        "GET https://api.github.com/repos/acme/widgets/installation": Response.json(
          { message: "Not Found" },
          { status: 404 },
        ),
      },
    );
    const res = await handle(tokenRequest("Bearer good-oidc"));
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: string }).error).toContain("not installed on acme/widgets");
    expect(calls).toHaveLength(1);
  });

  it("returns 502 when GitHub refuses to create the token", async () => {
    const { handle } = handler(
      {},
      {
        ...okResponses(),
        "POST https://api.github.com/app/installations/42/access_tokens": Response.json(
          { message: "nope" },
          { status: 422 },
        ),
      },
    );
    const res = await handle(tokenRequest("Bearer good-oidc"));
    expect(res.status).toBe(502);
  });

  it("serves /healthz and 404s other paths", async () => {
    const { handle } = handler();
    const health = await handle(new Request("https://x.dev/healthz"));
    expect(health.status).toBe(200);
    expect(await health.text()).toBe("ok");
    expect((await handle(new Request("https://x.dev/"))).status).toBe(404);
    expect((await handle(new Request("https://x.dev/token"))).status).toBe(405);
  });
});
