/**
 * Failure notice posted back to the PR/issue when an allowed run fails, so
 * the person who typed the command isn't left with silence.
 *
 * Only fixed text is posted: the agent failure category (a closed set
 * produced by `classifyAgentFailure`) or `internal_error`. Raw error
 * messages are never echoed, since they may carry provider output.
 */

const AGENT_FAILURE = /^agent exited with code -?\d+ \(([a-z_]+)\)$/;

const HINTS: Record<string, string> = {
  provider_auth_or_access: "the provider rejected the API key; check the workflow secret",
  provider_rate_limit: "the provider rate-limited the request; try again later",
  model_unavailable:
    "the configured model is unavailable at the provider; try a different `model` in `.github/openbot.yml`",
  invalid_request: "the provider rejected the request; check `model` in `.github/openbot.yml`",
  network: "the provider could not be reached; try again later",
};

export function failureNotice(err: unknown, runUrl: string | undefined): string {
  const message = err instanceof Error ? err.message : "";
  const category = AGENT_FAILURE.exec(message)?.[1] ?? "internal_error";
  const hint = HINTS[category];
  const lines = [
    `openbot couldn't complete this request (\`${category}\`)${hint ? `: ${hint}` : "."}`,
  ];
  if (runUrl !== undefined) lines.push("", `See the [workflow run](${runUrl}) for details.`);
  return lines.join("\n");
}

export function workflowRunUrl(env: Record<string, string | undefined>): string | undefined {
  const { GITHUB_SERVER_URL: server, GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: runId } = env;
  if (!server || !repo || !runId) return undefined;
  return `${server}/${repo}/actions/runs/${runId}`;
}
