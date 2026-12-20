/**
 * openbot GitHub Action entrypoint (P2, Action shell).
 *
 * Deployment model: the bot runs INSIDE the workflow runner — no server, no
 * webhook. GitHub writes the triggering payload to `GITHUB_EVENT_PATH`; the
 * workflow provides `GITHUB_TOKEN` (with `issues: write` + `pull-requests:
 * write`) and provider keys as workflow-secret env vars. With
 * `id-token: write` and the openbot App installed, the Action swaps the
 * workflow's OIDC token for an App installation token (see app-token.ts) so
 * replies are posted as openbot-review[bot]; otherwise it posts with GITHUB_TOKEN.
 *
 * Flow: parse event → parseCommand → (unsupported: guidance reply) →
 * write gate (unconditional, fail closed) → load repo config from the
 * default branch → mode gate → runReadJob (read-only engine: clone the PR
 * head at the pinned SHA, run the pinned OpenCode CLI with a hardened
 * allowlisted env, sanitize, post a COMMENT-only review).
 *
 * Security invariants (unchanged from P1):
 * - Provider keys come ONLY from workflow-secret env vars — never from
 *   action inputs, never from the event payload, and `GITHUB_TOKEN` never
 *   reaches the agent environment.
 * - The installation/workflow token flows into `ReadJobInput.installationToken`
 *   only (clone auth), never into the agent env.
 * - Output is sanitized (regex redaction + configured-secret hard gate)
 *   before anything is posted.
 */
import { randomUUID } from "node:crypto";

import { Octokit } from "@octokit/rest";

import {
  buildInlineConfig,
  checkWriteAccess,
  loadRepoConfig,
  parseCommand,
  runReadJob,
} from "@openbot/core";
import type { OctokitLike, RunMeta } from "@openbot/core";

import { resolveToken } from "./app-token.js";
import { parseEventFile } from "./event.js";
import type { ActionEvent } from "./event.js";
import { failureNotice, workflowRunUrl } from "./failure.js";
import { collectProviderEnv } from "./provider-env.js";

/** Post the "addressed to us but can't run" guidance reply. */
async function postGuidance(octo: OctokitLike, event: ActionEvent, reason: string): Promise<void> {
  await octo.issues.createComment({
    owner: event.owner,
    repo: event.repo,
    issue_number: event.number,
    body: `openbot: ${reason}\n\n_Inline config in effect: \`${buildInlineConfig()}\` (read-only)._`,
  });
}

const MISSING_MODEL_GUIDANCE = [
  "no model is configured. Add a `model:` line to `.github/openbot.yml` on the",
  "default branch, in OpenCode's `provider/model` form, for example:",
  "",
  "```yaml",
  "model: anthropic/claude-sonnet-4-5",
  "```",
  "",
  "and pass that provider's key (or `OPENCODE_API_KEY`) as a secret in the workflow `env:`.",
].join("\n");

async function main(): Promise<void> {
  const eventPath = process.env.GITHUB_EVENT_PATH;
  const token = process.env.GITHUB_TOKEN;
  if (eventPath === undefined || eventPath === "" || token === undefined || token === "") {
    throw new Error("GITHUB_EVENT_PATH and GITHUB_TOKEN must be set by the Actions runtime");
  }

  const event = await parseEventFile(eventPath);
  if (event === null) {
    // Unsupported event (push, schedule, …): silent no-op.
    return;
  }

  // Not addressed to us: return before touching the token service.
  if (parseCommand(event.commentBody, event.isPr) === null) return;

  // Post as openbot-review[bot] when the App token exchange works; otherwise
  // fall back to the workflow token (github-actions[bot]).
  const { token: authToken } = await resolveToken(process.env);

  const octo = new Octokit({ auth: authToken }) as unknown as Parameters<
    typeof runReadJob
  >[0]["octokit"];

  // 1) Is the comment addressed to us?
  const parsed = parseCommand(event.commentBody, event.isPr);
  if (parsed === null) return; // not ours — never react
  if (parsed.kind === "unsupported") {
    await postGuidance(octo, event, parsed.reason);
    return;
  }

  // 2) Unconditional write gate; silent denial (fail closed).
  const allowed = await checkWriteAccess(octo, { owner: event.owner, repo: event.repo }, event.triggerUser);
  if (!allowed) return;

  // 3) Repo config from the repository's default branch.
  const config = await loadRepoConfig(octo, {
    owner: event.owner,
    repo: event.repo,
    ref: event.defaultBranch,
  });

  // 4) Mode gate.
  if (!config.modes[parsed.kind]) return;

  // 4b) A model is required: without one the CLI picks its own default,
  //     which rarely matches the key the workflow provides.
  if (config.model.trim() === "") {
    await octo.issues.createComment({
      owner: event.owner,
      repo: event.repo,
      issue_number: event.number,
      body: `openbot: ${MISSING_MODEL_GUIDANCE}`,
    });
    return;
  }

  // 5) Run the read-only engine; post is handled inside.
  const meta: RunMeta = {
    runId: randomUUID(), installId: 0,
    owner: event.owner,
    repo: event.repo,
    kind: event.kind,
    number: event.number,
    command: parsed.kind,
    model: config.model,
    triggerUser: event.triggerUser,
    prompt: parsed.kind === "oc" ? parsed.prompt : undefined,
  };

  const jobTimeoutRaw = process.env.JOB_TIMEOUT_MS;
  const jobTimeoutMs =
    jobTimeoutRaw !== undefined && jobTimeoutRaw !== "" ? Number(jobTimeoutRaw) : undefined;

  let outcome: Awaited<ReturnType<typeof runReadJob>>;
  try {
    outcome = await runReadJob({
      octokit: octo,
      meta,
      config,
      settings: { providerEnv: collectProviderEnv(process.env) },
      installationToken: authToken,
      repoCloneUrl: event.cloneUrl || undefined,
      jobTimeoutMs: Number.isFinite(jobTimeoutMs) ? jobTimeoutMs : undefined,
    });
  } catch (err) {
    // The caller passed the write gate, so tell them the run failed instead
    // of staying silent. Best-effort: the original error is what we rethrow.
    await octo.issues
      .createComment({
        owner: event.owner,
        repo: event.repo,
        issue_number: event.number,
        body: failureNotice(err, workflowRunUrl(process.env)),
      })
      .catch((postErr: unknown) => {
        console.error(
          `openbot: failed to post failure notice: ${postErr instanceof Error ? postErr.message : String(postErr)}`,
        );
      });
    throw err;
  }

  if (!outcome.posted) {
    console.log(`openbot: nothing posted (${outcome.reason ?? "no outcome"})`);
  }
}

main().catch((err: unknown) => {
  // Surface failures through the Action's stderr; the workflow run goes red.
  console.error(`openbot: job failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
