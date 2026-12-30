/**
 * Failure notice shown in place of the answer when an accepted run fails, so
 * the person who typed the command isn't left with silence (or with a
 * placeholder that never changes).
 *
 * Only fixed text is posted: the agent failure category (a closed set
 * produced by `classifyAgentFailure`) or `internal_error`. Raw error
 * messages are never echoed, since they may carry provider output.
 */

const AGENT_FAILURE = /^agent exited with code -?\d+ \(([a-z_]+)\)$/;

const HINTS: Record<string, string> = {
  provider_auth_or_access:
    "the provider rejected the API key; check the key configured for openbot",
  provider_rate_limit: "the provider rate-limited the request; try again later",
  model_unavailable:
    "the configured model is unavailable at the provider; try a different `model` in `.github/openbot.yml`",
  invalid_request: "the provider rejected the request; check `model` in `.github/openbot.yml`",
  network: "the provider could not be reached; try again later",
};

/**
 * @param runUrl Link to the workflow run, when the shell has one (the Action
 *   does; the App does not).
 */
export function failureNotice(err: unknown, runUrl: string | undefined): string {
  const message = err instanceof Error ? err.message : "";
  const category = AGENT_FAILURE.exec(message)?.[1] ?? "internal_error";
  const hint = HINTS[category];
  const lines = [
    `openbot couldn't complete this request (\`${category}\`)${hint ? `: ${hint}` : "."}`,
  ];
  if (runUrl) lines.push("", `See the [workflow run](${runUrl}) for details.`);
  return lines.join("\n");
}
