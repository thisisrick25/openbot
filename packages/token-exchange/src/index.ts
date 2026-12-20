/**
 * Cloudflare Worker entrypoint for the openbot token exchange.
 *
 * Secrets (set with `wrangler secret put`):
 * - `APP_ID`          — the openbot GitHub App's numeric App ID.
 * - `APP_PRIVATE_KEY` — the App private key PEM as downloaded from GitHub.
 * Vars (wrangler.toml):
 * - `OIDC_AUDIENCE`   — audience the Action requests; default `openbot`.
 */
import { DEFAULT_AUDIENCE, createAppJwtSigner, createOidcVerifier } from "./crypto.js";
import { createHandler } from "./handler.js";

export interface Env {
  APP_ID: string;
  APP_PRIVATE_KEY: string;
  OIDC_AUDIENCE?: string;
}

let cached: { env: Env; handle: (request: Request) => Promise<Response> } | undefined;

function handlerFor(env: Env): (request: Request) => Promise<Response> {
  if (cached?.env !== env) {
    cached = {
      env,
      handle: createHandler({
        verifyOidc: createOidcVerifier(env.OIDC_AUDIENCE || DEFAULT_AUDIENCE),
        appJwt: createAppJwtSigner(env.APP_ID, env.APP_PRIVATE_KEY),
        fetch: (input, init) => fetch(input, init),
      }),
    };
  }
  return cached.handle;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return handlerFor(env)(request);
  },
};
