/**
 * Link to the workflow run this Action is executing in, shown in the bot's
 * placeholder and failure notice. `undefined` outside GitHub Actions.
 */
export function workflowRunUrl(env: Record<string, string | undefined>): string | undefined {
  const { GITHUB_SERVER_URL: server, GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: runId } = env;
  if (!server || !repo || !runId) return undefined;
  return `${server}/${repo}/actions/runs/${runId}`;
}
