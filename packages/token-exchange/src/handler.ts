/**
 * openbot token exchange: trade a GitHub Actions OIDC token for a short-lived
 * openbot GitHub App installation token scoped to the calling repository.
 *
 * Why: comments posted with the workflow's `GITHUB_TOKEN` appear as
 * `github-actions[bot]`. Comments posted with an App installation token
 * appear as `openbot-review[bot]`. Only this service holds the App private key; the
 * workflow proves which repository it runs in with an OIDC token GitHub signs.
 *
 * Routes:
 * - `POST /token` with `Authorization: Bearer <OIDC JWT>` →
 *   `200 {"token","expires_at"}` | `401` bad/missing OIDC token |
 *   `404` App not installed on the repository | `502` GitHub API failure.
 * - `GET /healthz` → `200 ok`.
 *
 * The issued token is limited to the single repository named in the OIDC
 * `repository` claim and to the permissions openbot needs to post.
 */

/** Permissions requested for every issued token (never more). */
export const TOKEN_PERMISSIONS = {
  issues: "write",
  pull_requests: "write",
  contents: "read",
  metadata: "read",
} as const;

/** Claims we rely on from a verified GitHub Actions OIDC token. */
export interface OidcClaims {
  /** `owner/repo` of the repository the workflow runs in. */
  repository: string;
}

export interface HandlerDeps {
  /** Verify the OIDC JWT (signature, issuer, audience, expiry); throw if invalid. */
  verifyOidc(token: string): Promise<OidcClaims>;
  /** Mint a GitHub App JWT (RS256, ≤10 min) for App-level API calls. */
  appJwt(): Promise<string>;
  /** `fetch` used for GitHub API calls (injected for tests). */
  fetch: typeof fetch;
  /** GitHub API base URL. */
  apiBase?: string;
}

const REPOSITORY_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function githubHeaders(jwt: string): Record<string, string> {
  return {
    accept: "application/vnd.github+json",
    authorization: `Bearer ${jwt}`,
    "user-agent": "openbot-token-exchange",
    "x-github-api-version": "2022-11-28",
  };
}

export function createHandler(deps: HandlerDeps): (request: Request) => Promise<Response> {
  const apiBase = (deps.apiBase ?? "https://api.github.com").replace(/\/+$/, "");

  return async (request) => {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/healthz") {
      return new Response("ok", { status: 200 });
    }
    if (url.pathname !== "/token") {
      return json(404, { error: "not found" });
    }
    if (request.method !== "POST") {
      return json(405, { error: "use POST" });
    }

    const auth = request.headers.get("authorization") ?? "";
    const match = /^Bearer\s+(\S+)$/i.exec(auth);
    if (match === null) {
      return json(401, { error: "missing bearer OIDC token" });
    }

    let claims: OidcClaims;
    try {
      claims = await deps.verifyOidc(match[1]!);
    } catch {
      return json(401, { error: "invalid OIDC token" });
    }
    const repository = claims.repository;
    if (typeof repository !== "string" || !REPOSITORY_RE.test(repository)) {
      return json(401, { error: "OIDC token has no usable repository claim" });
    }
    const repoName = repository.split("/")[1]!;

    let jwt: string;
    try {
      jwt = await deps.appJwt();
    } catch {
      return json(500, { error: "token service is misconfigured" });
    }

    const installRes = await deps.fetch(`${apiBase}/repos/${repository}/installation`, {
      headers: githubHeaders(jwt),
    });
    if (installRes.status === 404) {
      return json(404, { error: `the openbot GitHub App is not installed on ${repository}` });
    }
    if (!installRes.ok) {
      return json(502, { error: `GitHub API returned ${installRes.status} looking up the installation` });
    }
    const installation = (await installRes.json()) as { id?: unknown };
    if (typeof installation.id !== "number") {
      return json(502, { error: "GitHub API returned no installation id" });
    }

    const tokenRes = await deps.fetch(`${apiBase}/app/installations/${installation.id}/access_tokens`, {
      method: "POST",
      headers: { ...githubHeaders(jwt), "content-type": "application/json" },
      body: JSON.stringify({ repositories: [repoName], permissions: TOKEN_PERMISSIONS }),
    });
    if (!tokenRes.ok) {
      return json(502, { error: `GitHub API returned ${tokenRes.status} creating the token` });
    }
    const issued = (await tokenRes.json()) as { token?: unknown; expires_at?: unknown };
    if (typeof issued.token !== "string") {
      return json(502, { error: "GitHub API returned no token" });
    }
    return json(200, { token: issued.token, expires_at: issued.expires_at ?? null });
  };
}
