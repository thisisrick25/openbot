/**
 * Resolve the GitHub token the Action posts with.
 *
 * Preferred: exchange the workflow's OIDC token with the openbot token
 * service (`OPENBOT_APP_URL`) for an openbot App installation token, so
 * comments appear as `openbot-review[bot]`. Requires `permissions: id-token: write`
 * in the workflow and the openbot App installed on the repository.
 *
 * Fallback: the workflow's `GITHUB_TOKEN` (comments appear as
 * `github-actions[bot]`). Any exchange failure falls back with a warning;
 * the exchange never makes a run fail.
 */

/** OIDC audience the token service expects. */
export const OIDC_AUDIENCE = "openbot";

const TIMEOUT_MS = 10_000;

export interface ResolvedToken {
  token: string;
  source: "app" | "workflow";
}

export interface ResolveTokenDeps {
  fetch?: typeof fetch;
  log?: (message: string) => void;
}

async function errorDetail(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { error?: unknown };
    if (typeof body.error === "string") return `${res.status}: ${body.error}`;
  } catch {
    // not JSON
  }
  return String(res.status);
}

export async function resolveToken(
  env: NodeJS.ProcessEnv,
  deps: ResolveTokenDeps = {},
): Promise<ResolvedToken> {
  const fetchImpl = deps.fetch ?? fetch;
  const log = deps.log ?? ((m: string) => console.log(m));

  const workflowToken = env.GITHUB_TOKEN ?? "";
  const fallback = (reason: string): ResolvedToken => {
    log(`openbot: posting as github-actions[bot] (${reason})`);
    return { token: workflowToken, source: "workflow" };
  };

  const appUrl = (env.OPENBOT_APP_URL ?? "").trim().replace(/\/+$/, "");
  if (appUrl === "") return fallback("app-url is empty");

  const requestUrl = env.ACTIONS_ID_TOKEN_REQUEST_URL ?? "";
  const requestToken = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN ?? "";
  if (requestUrl === "" || requestToken === "") {
    return fallback("add `id-token: write` to the workflow permissions to post as openbot-review[bot]");
  }

  try {
    const oidcUrl = new URL(requestUrl);
    oidcUrl.searchParams.set("audience", OIDC_AUDIENCE);
    const oidcRes = await fetchImpl(oidcUrl, {
      headers: { authorization: `Bearer ${requestToken}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!oidcRes.ok) return fallback(`OIDC token request failed with ${oidcRes.status}`);
    const oidc = ((await oidcRes.json()) as { value?: unknown }).value;
    if (typeof oidc !== "string" || oidc === "") return fallback("OIDC token response had no value");

    const exchangeRes = await fetchImpl(`${appUrl}/token`, {
      method: "POST",
      headers: { authorization: `Bearer ${oidc}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!exchangeRes.ok) {
      return fallback(`token exchange failed with ${await errorDetail(exchangeRes)}`);
    }
    const token = ((await exchangeRes.json()) as { token?: unknown }).token;
    if (typeof token !== "string" || token === "") return fallback("token exchange returned no token");

    // Keep the token out of the logs even if something echoes it later.
    log(`::add-mask::${token}`);
    log("openbot: posting as the openbot GitHub App");
    return { token, source: "app" };
  } catch (err) {
    return fallback(`token exchange error: ${err instanceof Error ? err.message : String(err)}`);
  }
}
