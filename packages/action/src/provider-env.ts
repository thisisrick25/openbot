/**
 * Which runner env vars reach the agent as provider credentials/settings.
 *
 * OpenCode supports many providers, each reading its own variables
 * (`ANTHROPIC_API_KEY`, `OPENROUTER_API_KEY`, `NVIDIA_API_KEY`, …). Rather
 * than hardcoding a list that goes stale, the action forwards:
 *
 * 1. every non-empty variable whose name ends in `_API_KEY`, except names
 *    under the runner's own namespaces (`GITHUB_`, `ACTIONS_`, `RUNNER_`);
 * 2. any extra variable NAMES listed in the `env-vars` action input (passed
 *    to the script as `OPENBOT_EXTRA_ENV`), for providers that need more
 *    than a key — e.g. `AWS_REGION`, `CLOUDFLARE_ACCOUNT_ID`.
 *
 * The input carries names only; values still come from workflow secrets on
 * the step's `env:`. `GITHUB_TOKEN` and other runner-namespaced names are
 * refused even when listed explicitly, so the workflow token can never be
 * forwarded to the agent.
 */

/** Runner-owned prefixes that are never forwarded. */
const RESERVED_PREFIXES = ["GITHUB_", "ACTIONS_", "RUNNER_"] as const;

/** Names the action uses for its own plumbing; never forwarded. */
const RESERVED_NAMES = new Set(["OPENBOT_EXTRA_ENV", "JOB_TIMEOUT_MS"]);

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function isReserved(name: string): boolean {
  const upper = name.toUpperCase();
  return RESERVED_NAMES.has(upper) || RESERVED_PREFIXES.some((p) => upper.startsWith(p));
}

/** Parse the `env-vars` input: names separated by commas and/or whitespace. */
export function parseExtraEnvNames(raw: string | undefined): string[] {
  if (raw === undefined) return [];
  return raw
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter((s) => s !== "" && ENV_NAME.test(s));
}

/** Collect the provider env the engine forwards to the agent. */
export function collectProviderEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  const add = (name: string): void => {
    if (isReserved(name)) return;
    const value = env[name];
    if (typeof value === "string" && value.trim() !== "") out[name] = value;
  };
  for (const name of Object.keys(env)) {
    if (name.toUpperCase().endsWith("_API_KEY")) add(name);
  }
  for (const name of parseExtraEnvNames(env.OPENBOT_EXTRA_ENV)) add(name);
  return out;
}
