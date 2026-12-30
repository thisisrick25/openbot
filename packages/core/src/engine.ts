import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { fetchIssueContext } from "./context/issue.js";
import { fetchPrContext } from "./context/pr.js";
import { makeLogger } from "./log.js";
import { parseEventStream } from "./parser/events.js";
import { failureNotice } from "./poster/failure.js";
import { postIssueComment, postPrReview, withFooter } from "./poster/post.js";
import {
  addReaction,
  deleteReply,
  editReply,
  placeholderText,
  postReply,
  quoteOf,
  type PostedReply,
} from "./poster/reply.js";
import { buildOcPrompt } from "./prompts/oc.js";
import { buildReviewPrompt } from "./prompts/review.js";
import { commentableLines } from "./review/diff-lines.js";
import { parseReviewOutput, renderReview, type ReviewOutput } from "./review/findings.js";
import { buildAgentEnv } from "./runner/config.js";
import { runAgent } from "./runner/run.js";
import { assertNoConfiguredSecrets, sanitizeText } from "./sanitize/secrets.js";
import type { IssueContext, OctokitLike, Outcome, PrContext, RepoConfig, RunMeta } from "./types.js";
import { prepareWorkspace } from "./workspace/clone.js";

const log = makeLogger("engine");

/**
 * Post a parsed review: inline comments on commentable diff lines, the rest
 * in the summary body. GitHub rejects the whole review (422) if any inline
 * comment cannot be placed, so on 422 retry once with every finding in the
 * body and no inline comments. `quote` (the command being answered, or "")
 * opens the summary body on both attempts.
 */
async function postStructuredReview(
  octokit: OctokitLike,
  ref: { owner: string; repo: string; number: number },
  output: ReviewOutput,
  prContext: PrContext,
  meta: RunMeta,
  durationMs: number,
  quote: string,
): Promise<string> {
  const rendered = renderReview(output, commentableLines(prContext));
  try {
    return await postPrReview(octokit, ref, quote + withFooter(rendered.body, meta, durationMs), {
      commitId: prContext.headSha,
      comments: rendered.comments,
    });
  } catch (err) {
    const status = (err as { status?: unknown } | null)?.status;
    if (status !== 422 || rendered.comments.length === 0) throw err;
    log.warn(
      { runId: meta.runId, inlineComments: rendered.comments.length },
      "engine: inline review comments rejected; retrying with findings in the body",
    );
    const flat = renderReview(output, new Map());
    return postPrReview(octokit, ref, quote + withFooter(flat.body, meta, durationMs));
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Where a reply to the trigger comment goes. A `/review` is announced and
 * reported in the conversation even when it was typed in an inline diff
 * thread, because the review it produces is not part of that thread.
 */
function replyOptions(meta: RunMeta): { inThread?: boolean } {
  return meta.command === "review" ? { inThread: false } : {};
}

/**
 * Post the "working on it" placeholder. Best-effort: a job without a
 * placeholder still runs and still posts its result.
 */
async function postPlaceholder(input: ReadJobInput): Promise<PostedReply | undefined> {
  const { octokit, meta } = input;
  try {
    const reply = await postReply(
      octokit,
      meta,
      placeholderText(meta.command, meta.runId, input.runUrl),
      replyOptions(meta),
    );
    // Without an id the placeholder can be neither edited nor deleted.
    return reply.id === 0 ? undefined : reply;
  } catch (err) {
    log.warn(
      { runId: meta.runId, error: errorMessage(err) },
      "engine: placeholder could not be posted",
    );
    return undefined;
  }
}

/** Delete the placeholder, best-effort. */
async function removePlaceholder(
  octokit: OctokitLike,
  meta: RunMeta,
  placeholder: PostedReply,
): Promise<void> {
  try {
    await deleteReply(octokit, meta, placeholder);
  } catch (err) {
    log.warn(
      { runId: meta.runId, error: errorMessage(err) },
      "engine: placeholder could not be removed",
    );
  }
}

/**
 * Put `text` where the placeholder is: edit it in place, or, when there is no
 * placeholder or the edit is rejected, post a fresh reply (and remove the
 * placeholder so it does not linger).
 */
async function deliver(
  octokit: OctokitLike,
  meta: RunMeta,
  placeholder: PostedReply | undefined,
  text: string,
): Promise<PostedReply> {
  if (placeholder !== undefined) {
    try {
      await editReply(octokit, meta, placeholder, text);
      return placeholder;
    } catch (err) {
      log.warn(
        { runId: meta.runId, error: errorMessage(err) },
        "engine: placeholder could not be edited; posting a new reply",
      );
    }
  }
  const fresh = await postReply(octokit, meta, text, replyOptions(meta));
  if (placeholder !== undefined) await removePlaceholder(octokit, meta, placeholder);
  return fresh;
}

export type AgentFailureCategory =
  | "provider_auth_or_access"
  | "provider_rate_limit"
  | "model_unavailable"
  | "invalid_request"
  | "network"
  | "unknown";

/**
 * Reduce child output to a fixed, non-sensitive diagnostic category.
 * Raw output is never returned, logged, or placed in an error message.
 */
export function classifyAgentFailure(stdout: string, stderr: string): AgentFailureCategory {
  const diagnostic = `${stdout}\n${stderr}`.slice(-65_536).toLowerCase();
  if (/\b(?:401|403)\b|unauthori[sz]ed|authentication failed|invalid api[- ]?key|api key (?:is )?(?:invalid|missing)/.test(diagnostic)) {
    return "provider_auth_or_access";
  }
  if (/\b429\b|rate.?limit|too many requests|quota exceeded|billing limit/.test(diagnostic)) {
    return "provider_rate_limit";
  }
  // Checked before the generic 400 rule: NVIDIA reports a degraded model as
  // HTTP 400 ("DEGRADED function cannot be invoked") and a retired one as
  // 410 ("end of life ... no longer available").
  if (/model.{0,80}(?:not found|unavailable|does not exist)|(?:not found|unavailable).{0,80}model|no model is available|cannot initialize provider|degraded function|end of life|no longer available|\b410\b/.test(diagnostic)) {
    return "model_unavailable";
  }
  if (/\b(?:400|422)\b|bad request|invalid request|unsupported (?:parameter|field)|validation error/.test(diagnostic)) {
    return "invalid_request";
  }
  if (/econn[a-z]+|enotfound|etimedout|fetch failed|network error|socket hang up|connection refused/.test(diagnostic)) {
    return "network";
  }
  return "unknown";
}

/**
 * Everything one read-only job needs. This is the contract between the app
 * layer (queue dispatch) and the engine.
 */
export interface ReadJobInput {
  /** Octokit authenticated as the installation; used for context + posting. */
  octokit: OctokitLike;
  /** Identity and coordinates of the run (repo, PR/issue, command, model). */
  meta: RunMeta;
  /** Repo config loaded from the BASE ref by the caller. */
  config: RepoConfig;
  /** Install-level settings; `providerEnv` is the decrypted provider key env. */
  settings: { providerEnv: Record<string, string> };
  /**
   * Installation access token. Used ONLY to authenticate the workspace fetch
   * (`Authorization: Basic x-access-token:<token>` as a git `-c` argument);
   * it never reaches the agent's allowlisted environment.
   */
  installationToken: string;
  /**
   * Pre-assembled working directory for the agent. When provided, the engine
   * SKIPS cloning entirely and runs the agent in this directory — and never
   * deletes it (the caller owns its lifecycle). When omitted, a fresh temp
   * workspace is prepared (PR: shallow clone at the pinned head SHA) and
   * removed on every exit path. Task 14's e2e test depends on this hook.
   */
  workspaceDir?: string;
  /**
   * HTTPS clone URL of the BASE repository, used for the PR workspace fetch.
   * Taken from the caller's context (webhook payload `repository.clone_url`)
   * so no host is ever hardcoded here. When omitted, the GitHub.com default
   * `https://github.com/<owner>/<repo>` is used (P1 plan Task 11 fallback).
   */
  repoCloneUrl?: string;
  /**
   * Optional per-job timeout in milliseconds. When omitted, the global
   * `DEFAULT_JOB_TIMEOUT_MS` (15 minutes) is used. The app layer reads this
   * from `JOB_TIMEOUT_MS` and passes it through; the engine only consumes
   * the number.
   */
  jobTimeoutMs?: number;
  /**
   * Link to where this run can be watched (the Action's workflow run page).
   * Shown in the placeholder and in a failure notice; omitted when the caller
   * has no such page.
   */
  runUrl?: string;
}

/**
 * Default job deadline (P1 global constraint): 15 minutes. The agent child is
 * SIGKILLed past it and the job fails.
 */
export const DEFAULT_JOB_TIMEOUT_MS = 900_000;

/**
 * Run one read-only job end to end:
 *
 * 1. mode gate — `config.modes[meta.command]` false → `{ posted: false,
 *    reason: "disabled:<mode>" }`, nothing else happens;
 * 2. context — `fetchPrContext` (with the repo's `max_diff_bytes` cap) or
 *    `fetchIssueContext`, by `meta.kind`;
 * 3. workspace — `input.workspaceDir` when given (no clone, never deleted),
 *    otherwise a fresh temp dir; for PR jobs it is a shallow clone of the
 *    BASE repo fetched at `refs/pull/<N>/head`, checked out at the pinned
 *    head SHA, auth via a git `-c http.extraHeader` argument only;
 * 4. prompt — `buildReviewPrompt` (PR `/review`) or `buildOcPrompt`
 *    (`/oc`, on a PR or an issue), then
 *    `opencode run --standalone --format json <prompt>` under the hardened
 *    allowlisted environment (binary: `process.env.OPENCODE_BIN ?? "opencode"`);
 * 5. sanitize gate, in this exact order: `assertNoConfiguredSecrets` on the
 *    RAW agent output (throws on any configured key value — the error
 *    propagates, NOTHING is posted), then `sanitizeText` redacts
 *    secret-shaped matches in place;
 * 6. post — with the run footer appended. A `/review` is a PR review (review
 *    event `COMMENT` only). An `/oc` answer is a reply to the trigger
 *    comment; without `meta.trigger` it is posted as before (PR → review,
 *    issue → `postIssueComment`);
 * 7. cleanup — a prepared (engine-owned) workspace is removed best-effort in
 *    a `finally` block on EVERY exit path; a caller-provided `workspaceDir`
 *    is never touched.
 *
 * When `meta.trigger` is set, an accepted job (past the gates of step 1) also
 * acknowledges the trigger comment: a thumbs-up reaction, then a placeholder
 * reply. An `/oc` answer replaces the placeholder in place; a `/review`
 * opens with the quoted command and the placeholder is deleted. If the job
 * fails, a confused reaction is added and the placeholder becomes a failure
 * notice (fixed category only, never raw output). All of this is best-effort
 * and never changes the job's result.
 *
 * Resolves with `{ posted: true, htmlUrl }` after a successful post.
 * Every other failure — context fetch, clone, agent spawn, timeout,
 * configured-secret leak, posting — propagates to the caller.
 */
export async function runReadJob(input: ReadJobInput): Promise<Outcome> {
  const { meta, config, octokit } = input;

  // 1) Mode gate: disabled modes short-circuit before any API call or clone.
  if (!config.modes[meta.command]) {
    log.info({ runId: meta.runId, mode: meta.command }, "engine: mode disabled");
    return { posted: false, reason: `disabled:${meta.command}` };
  }

  // `/review` is a PR-only command (parseCommand already rejects it on
  // issues); a review job without a PR is a malformed payload, not an error.
  if (meta.command === "review" && meta.kind !== "pr") {
    log.warn({ runId: meta.runId, kind: meta.kind }, "engine: review job without a PR");
    return { posted: false, reason: "unsupported:review-on-issue" };
  }

  // No trigger comment to answer: run and post exactly as before.
  if (meta.trigger === undefined) return executeJob(input, undefined);

  await addReaction(octokit, meta, "+1");
  const placeholder = await postPlaceholder(input);
  try {
    return await executeJob(input, placeholder);
  } catch (err) {
    await addReaction(octokit, meta, "confused");
    try {
      await deliver(octokit, meta, placeholder, failureNotice(err, input.runUrl));
    } catch (postErr) {
      log.warn(
        { runId: meta.runId, error: errorMessage(postErr) },
        "engine: failure notice could not be posted",
      );
    }
    throw err;
  }
}

/** Steps 2 to 7 of `runReadJob`: everything after the gates. */
async function executeJob(
  input: ReadJobInput,
  placeholder: PostedReply | undefined,
): Promise<Outcome> {
  const { meta, config, octokit } = input;
  const startedAt = Date.now();

  // 2) Context, by kind.
  let prContext: PrContext | undefined;
  let issueContext: IssueContext | undefined;
  if (meta.kind === "pr") {
    prContext = await fetchPrContext(octokit, {
      owner: meta.owner,
      repo: meta.repo,
      number: meta.number,
      maxDiffBytes: config.max_diff_bytes,
    });
  } else {
    issueContext = await fetchIssueContext(octokit, {
      owner: meta.owner,
      repo: meta.repo,
      number: meta.number,
    });
  }

  // 3) Workspace: caller-provided dir (owned by the caller) or a temp dir
  //    (owned by this job, removed in the finally below).
  const ownsWorkspace = input.workspaceDir === undefined;
  const workspace = input.workspaceDir ?? (await mkdtemp(join(tmpdir(), "openbot-run-")));

  try {
    if (ownsWorkspace && prContext !== undefined) {
      // PR jobs clone the BASE repo at the pinned PR head SHA. Credentials
      // travel only as a git `-c http.extraHeader` argument, base64 of
      // `x-access-token:<installationToken>`; never in a URL, never in the
      // agent environment.
      const repoUrl = input.repoCloneUrl ?? `https://github.com/${meta.owner}/${meta.repo}`;
      const authHeaderValue = Buffer.from(
        `x-access-token:${input.installationToken}`,
        "utf8",
      ).toString("base64");
      await prepareWorkspace({
        repoUrl,
        pullNumber: meta.number,
        headSha: prContext.headSha,
        destDir: workspace,
        authHeaderValue,
      });
    }
    // Issue jobs have no PR ref to fetch: the agent runs in the (empty)
    // workspace directory and everything it needs arrives via the prompt.

    // 4) Prompt + hardened agent run.
    const prompt =
      prContext !== undefined
        ? meta.command === "review"
          ? buildReviewPrompt(prContext, config)
          : buildOcPrompt(prContext, meta.prompt ?? "", config)
        : buildOcPrompt(issueContext as IssueContext, meta.prompt ?? "", config);
    // GitHub diffs and comments can contain NULs (for example, a UTF-16 file
    // committed as text). OS process arguments cannot, so preserve their
    // presence as a visible marker before passing the prompt to spawn().
    const safePrompt = prompt.replaceAll("\u0000", "␀");

    const cmd = process.env.OPENCODE_BIN ?? "opencode";
    const timeoutMs = input.jobTimeoutMs ?? DEFAULT_JOB_TIMEOUT_MS;
    const run = await runAgent({
      cmd,
      args: [
        "run",
        // Model selection comes from repo config (`model: provider/model` in
        // .github/openbot.yml); omitted entirely when unset so the CLI's own
        // default applies.
        ...(input.config.model ? ["--model", input.config.model] : []),
        "--standalone",
        "--format",
        "json",
        safePrompt,
      ],
      cwd: workspace,
      env: buildAgentEnv({ providerEnv: input.settings.providerEnv, model: input.config.model }),
      timeoutMs,
    });

    if (run.exitCode !== 0) {
      // Fail closed: never publish partial or empty output from a failed run.
      // Only a fixed category is derived from stdout/stderr; raw output may
      // contain sensitive data and is never logged or returned.
      const failureCategory = classifyAgentFailure(run.stdout, run.stderr);
      log.error(
        { runId: meta.runId, exitCode: run.exitCode, failureCategory },
        "engine: agent exited nonzero",
      );
      throw new Error(`agent exited with code ${run.exitCode} (${failureCategory})`);
    }

    const agent = parseEventStream(run.stdout, run.exitCode);

    // 5) Sanitize gate — order matters. The RAW output is hard-gated first:
    //    any exact configured key value aborts the job (throw) so nothing is
    //    posted. Only then is the surviving text redacted by shape.
    const knownSecrets = Object.values(input.settings.providerEnv);
    assertNoConfiguredSecrets(agent.finalText, knownSecrets);
    const { text: sanitized } = sanitizeText(agent.finalText, knownSecrets);

    // 6) Footer + post. An /oc answer replies to the trigger comment (taking
    //    the placeholder's place); a job without a trigger posts as before:
    //    PR → COMMENT review, issue → comment.
    const durationMs = Date.now() - startedAt;
    const ref = { owner: meta.owner, repo: meta.repo, number: meta.number };
    let htmlUrl: string;
    if (meta.command === "oc" && meta.trigger !== undefined) {
      const answer = withFooter(sanitized, meta, durationMs);
      htmlUrl = (await deliver(octokit, meta, placeholder, answer)).htmlUrl;
    } else if (prContext === undefined) {
      htmlUrl = await postIssueComment(octokit, ref, withFooter(sanitized, meta, durationMs));
    } else {
      // A /review run asks the model for structured findings. When they parse,
      // the verdict line and layout are computed here (not by the model) and
      // blocking/warning findings become inline comments. Anything else
      // (an /oc run, or a review whose JSON did not parse) is posted as text.
      const structured = meta.command === "review" ? parseReviewOutput(sanitized) : null;
      // The review opens with the command it answers ("" without a trigger).
      const quote = quoteOf(meta);
      if (structured === null) {
        htmlUrl = await postPrReview(octokit, ref, quote + withFooter(sanitized, meta, durationMs));
      } else {
        htmlUrl = await postStructuredReview(
          octokit,
          ref,
          structured,
          prContext,
          meta,
          durationMs,
          quote,
        );
      }
      // The review is a new post (GitHub cannot turn a comment into one), so
      // the placeholder has served its purpose.
      if (placeholder !== undefined) await removePlaceholder(octokit, meta, placeholder);
    }

    log.info(
      { runId: meta.runId, kind: meta.kind, number: meta.number, durationMs },
      "engine: job posted",
    );
    return { posted: true, htmlUrl };
  } finally {
    if (ownsWorkspace) {
      // Best-effort cleanup on every exit path (success, agent error,
      // timeout, sanitize failure). Never a caller-provided workspaceDir.
      await rm(workspace, { recursive: true, force: true }).catch((err: unknown) => {
        log.warn({ runId: meta.runId, workspace, err }, "engine: workspace cleanup failed");
      });
    }
  }
}
