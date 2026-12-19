/**
 * Environment and inline-configuration policy for the OpenCode agent child
 * process (the security core of a run).
 *
 * Security invariants (P1 plan, Global Constraints):
 * - The child environment is an ALLOWLIST, never a filtered copy of
 *   `process.env`: the five base keys (`PATH`, `HOME`, `LANG`, `TMPDIR`,
 *   `SYSTEMROOT`) when present, plus the provider API-key variables the
 *   caller explicitly passes in, plus the hardening variables below — and
 *   nothing else. No variable beginning with `GITHUB` can ever reach the
 *   agent, so installation tokens and Actions context can never leak into an
 *   untrusted checkout's view of the world.
 * - The agent is always hardened: `OPENCODE_CONFIG_CONTENT` injects an inline
 *   config that denies `bash`, `edit`, `write`, and `webfetch` (the agent
 *   stays read-only), `OPENCODE_PURE=1` keeps the CLI from loading user
 *   state, and `OPENCODE_DISABLE_PROJECT_CONFIG=1` plus
 *   `OPENCODE_DISABLE_EXTERNAL_SKILLS=1` stop the checked-out repository (or
 *   any external source) from injecting config or skills.
 * - The hardening variables are assigned LAST, so nothing the caller passes —
 *   not even by accident — can weaken them.
 *
 * This module is policy only: it never spawns a process. The spawn itself
 * lives in `run.ts`; production callers pair `buildAgentEnv` with `runAgent`.
 */

/** Tools the inline config denies outright, keeping the agent read-only. */
const DENIED_TOOLS = ["bash", "edit", "write", "webfetch"] as const;

/** The universal provider key: usable for any provider in OpenCode's catalog. */
export const UNIVERSAL_KEY_VAR = "OPENCODE_API_KEY";

function hasValue(env: Record<string, string>, name: string): boolean {
  const value = env[name];
  return typeof value === "string" && value.trim() !== "";
}

/**
 * Build the inline OpenCode configuration injected as
 * `OPENCODE_CONFIG_CONTENT`.
 *
 * The permission block always denies write-capable tools.
 *
 * Providers come from OpenCode's built-in catalog, which picks up each
 * provider's own key variable (e.g. `ANTHROPIC_API_KEY`) natively. On top of
 * that, `OPENCODE_API_KEY` works as a universal key: when it is set, the
 * model's provider (the segment before the first `/` of `model`) is not
 * `opencode` (which reads that variable natively), and the conventional
 * `<PROVIDER>_API_KEY` is not set, the provider is told to read its key from
 * `OPENCODE_API_KEY`. Only the variable NAME is placed in the config — never
 * a credential value.
 */
export function buildInlineConfig(providerEnv: Record<string, string> = {}, model = ""): string {
  const permission: Record<string, string> = {};
  for (const tool of DENIED_TOOLS) {
    permission[tool] = "deny";
  }

  const config: Record<string, unknown> = { permission };
  const slash = model.indexOf("/");
  const provider = slash > 0 ? model.slice(0, slash) : "";
  const nativeKey = `${provider.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_API_KEY`;
  if (
    provider !== "" &&
    provider !== "opencode" &&
    hasValue(providerEnv, UNIVERSAL_KEY_VAR) &&
    !hasValue(providerEnv, nativeKey)
  ) {
    // Note: `env` REPLACES the provider's native variable list in OpenCode,
    // which is why the native key check above must come first.
    config.providers = { [provider]: { env: [UNIVERSAL_KEY_VAR] } };
  }
  return JSON.stringify(config);
}

/** Base allowlist: the only parent-environment keys the agent may inherit. */
const BASE_ENV_ALLOWLIST = ["PATH", "HOME", "LANG", "TMPDIR", "SYSTEMROOT"] as const;

/** Options for {@link buildAgentEnv}. */
export interface BuildAgentEnvOptions {
  /**
   * Provider API-key variables to pass through EXPLICITLY, e.g.
   * `{ ANTHROPIC_API_KEY: "..." }`. These are decrypted by the app and handed
   * over directly; this module never scavenges secrets from `process.env`.
   * As defense in depth, keys beginning with `GITHUB` (in any casing) are
   * dropped even if a future caller passes one by mistake.
   */
  providerEnv: Record<string, string>;
  /** `provider/model` the run uses; selects the universal-key provider. */
  model?: string;
}

/**
 * Build the exact environment for the agent child process: the base
 * allowlist + the caller's provider variables + the hardening variables.
 *
 * The result is a fresh plain object; `spawn` uses it verbatim as the child's
 * entire environment, so no parent variable outside the allowlist can leak.
 */
export function buildAgentEnv(opts: BuildAgentEnvOptions): Record<string, string> {
  const env: Record<string, string> = {};

  // 1) Base allowlist — copied from the parent environment only when present
  //    (e.g. SYSTEMROOT exists on Windows, not on Linux). Everything else
  //    from the parent stays behind, so GITHUB_* cannot leak by construction.
  for (const key of BASE_ENV_ALLOWLIST) {
    const value = process.env[key];
    if (typeof value === "string") {
      env[key] = value;
    }
  }

  // 2) Provider variables, explicitly handed over by the caller.
  for (const [key, value] of Object.entries(opts.providerEnv)) {
    if (key.toUpperCase().startsWith("GITHUB")) {
      continue; // defense in depth: never a GITHUB_*, whatever the caller says
    }
    env[key] = value;
  }

  // 3) Hardening — assigned LAST so neither the base copy nor a provider
  //    variable (e.g. a stray OPENCODE_PURE) can weaken it.
  env.OPENCODE_PURE = "1";
  env.OPENCODE_DISABLE_PROJECT_CONFIG = "1";
  env.OPENCODE_DISABLE_EXTERNAL_SKILLS = "1";
  env.OPENCODE_CONFIG_CONTENT = buildInlineConfig(opts.providerEnv, opts.model ?? "");

  return env;
}
