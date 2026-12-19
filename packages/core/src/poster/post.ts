import { makeLogger } from "../log.js";
import type { OctokitLike, ReviewComment, RunMeta } from "../types.js";

const log = makeLogger("poster");

/**
 * The only review event this poster will ever submit. Global constraint:
 * reviews are always posted with `event: "COMMENT"` — never `APPROVE`, never
 * `REQUEST_CHANGES`. openbot reports; it never renders a verdict that gates a
 * merge. The value is declared once as a const literal and passed straight
 * into `pulls.createReview`, so no call site can send anything else.
 */
const REVIEW_EVENT = "COMMENT" as const;

/** Owner/repo/number triple identifying the PR or issue to post on. */
interface Target {
  owner: string;
  repo: string;
  number: number;
}

/**
 * Append the openbot run footer to a review or issue-comment body.
 *
 * Exact contracted format — everything after `body` is:
 *
 *   `\n\n---\n*openbot · <command> · <model> · <seconds>s · triggered by @<user> · run `<runId>`*`
 *
 * `<seconds>` is `durationMs` expressed in whole seconds (rounded; clamped to
 * never be negative). The footer carries run metadata only — the run id,
 * command, model, duration, and triggering user already visible on GitHub —
 * and never any credential material.
 */
export function withFooter(body: string, meta: RunMeta, durationMs: number): string {
  const seconds = Math.max(0, Math.round(durationMs / 1000));
  return (
    body +
    `\n\n---\n*openbot · ${meta.command} · ${meta.model} · ${seconds}s · ` +
    `triggered by @${meta.triggerUser} · run \`${meta.runId}\`*`
  );
}

/**
 * Post `body` as a standalone review on PR `target.number` via
 * `pulls.createReview` with `event: "COMMENT"` (see {@link REVIEW_EVENT}).
 *
 * Security invariants:
 * - The only credential in play is the already-authenticated `octokit`
 *   instance the caller hands in; this module accepts and transmits nothing
 *   else.
 * - The review event is always `COMMENT` — the bot never auto-approves and
 *   never requests changes.
 *
 * The caller (engine) is responsible for sanitizing `body` before it gets
 * here; this module posts exactly the text it is given.
 *
 * Resolves with the posted review's `html_url`, or `""` when the response
 * carries none. API failures propagate to the caller, which decides whether
 * the job failed.
 */
export async function postPrReview(
  octokit: OctokitLike,
  target: Target,
  body: string,
  inline: { commitId?: string; comments?: ReviewComment[] } = {},
): Promise<string> {
  const comments = inline.comments ?? [];
  const { data } = await octokit.pulls.createReview({
    owner: target.owner,
    repo: target.repo,
    pull_number: target.number,
    event: REVIEW_EVENT,
    body,
    // Inline comments are pinned to the reviewed commit so their line
    // numbers stay valid even if the PR moves on while the job runs.
    ...(comments.length > 0
      ? { ...(inline.commitId ? { commit_id: inline.commitId } : {}), comments }
      : {}),
  });
  const htmlUrl: string = data?.html_url ?? "";
  log.info(
    {
      owner: target.owner,
      repo: target.repo,
      number: target.number,
      event: REVIEW_EVENT,
      inlineComments: comments.length,
      posted: htmlUrl !== "",
    },
    "poster: PR review posted",
  );
  return htmlUrl;
}

/**
 * Post `body` as a plain comment on issue or PR `target.number` via
 * `issues.createComment`.
 *
 * Same security invariants as {@link postPrReview}: the authenticated
 * `octokit` instance is the only credential involved, the body is posted
 * exactly as given (the caller sanitizes), and API failures propagate.
 *
 * Resolves with the posted comment's `html_url`, or `""` when the response
 * carries none.
 */
export async function postIssueComment(
  octokit: OctokitLike,
  target: Target,
  body: string,
): Promise<string> {
  const { data } = await octokit.issues.createComment({
    owner: target.owner,
    repo: target.repo,
    issue_number: target.number,
    body,
  });
  const htmlUrl: string = data?.html_url ?? "";
  log.info(
    {
      owner: target.owner,
      repo: target.repo,
      number: target.number,
      posted: htmlUrl !== "",
    },
    "poster: issue comment posted",
  );
  return htmlUrl;
}
