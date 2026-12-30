import { makeLogger } from "../log.js";
import type { Mode, OctokitLike, TriggerComment } from "../types.js";

const log = makeLogger("reply");

/**
 * Where a response goes and what it answers. `RunMeta` satisfies this
 * structurally; the shells also build one for notices sent before a run
 * exists (unsupported command, missing model, budget).
 */
export interface ReplyContext {
  owner: string;
  repo: string;
  /** Issue or PR number. */
  number: number;
  triggerUser: string;
  trigger?: TriggerComment;
}

/** The only reactions the bot leaves: acknowledged, and failed. */
export type ReactionContent = "+1" | "confused";

/**
 * A response the bot posted. `comment` is an issue/PR conversation comment,
 * `thread` a reply inside an inline diff thread; the two are edited and
 * deleted through different endpoints. `id` is `0` when GitHub's response
 * carried none, in which case the reply cannot be edited or deleted later.
 */
export interface PostedReply {
  id: number;
  kind: "comment" | "thread";
  htmlUrl: string;
}

/** Longest command text repeated in a quote, in code points. */
const MAX_QUOTED_CHARS = 280;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * The quote that opens a response on a flat comment list, where GitHub has no
 * reply threads:
 *
 *   > @<user> asked ([link](<comment url>)):
 *   > <command text>
 *
 * followed by a blank line. The command is collapsed onto one line and cut at
 * {@link MAX_QUOTED_CHARS}, so a long or multi-line prompt cannot break out
 * of the quote. Returns `""` when there is no trigger comment.
 *
 * A quoted command never sets the bot off again: `parseCommand` only accepts
 * a command as the first thing in a comment, and this starts with `>`.
 */
export function quoteOf(ctx: ReplyContext): string {
  const trigger = ctx.trigger;
  if (trigger === undefined) return "";
  const chars = Array.from(trigger.body.replace(/\s+/g, " ").trim());
  const text =
    chars.length > MAX_QUOTED_CHARS
      ? `${chars.slice(0, MAX_QUOTED_CHARS).join("")}…`
      : chars.join("");
  const link = trigger.htmlUrl ? ` ([link](${trigger.htmlUrl}))` : "";
  return `> @${ctx.triggerUser} asked${link}:\n> ${text}\n\n`;
}

/**
 * The line shown while the agent runs. `runUrl` (the workflow run, when the
 * shell has one) lets a reader see what happened if the placeholder is ever
 * left behind by a job that was killed outright.
 */
export function placeholderText(command: Mode, runUrl?: string): string {
  const doing = command === "review" ? "Reviewing the changes" : "Reading the codebase";
  return `⏳ ${doing}…${runUrl ? ` ([view run](${runUrl}))` : ""}`;
}

/**
 * React to the command comment. Best-effort by contract: a reaction is a
 * courtesy, so a failure is logged and swallowed, never thrown. No-op without
 * a trigger comment.
 */
export async function addReaction(
  octokit: OctokitLike,
  ctx: ReplyContext,
  content: ReactionContent,
): Promise<void> {
  const trigger = ctx.trigger;
  if (trigger === undefined) return;
  const route =
    trigger.kind === "review"
      ? "POST /repos/{owner}/{repo}/pulls/comments/{comment_id}/reactions"
      : "POST /repos/{owner}/{repo}/issues/comments/{comment_id}/reactions";
  try {
    await octokit.request(route, {
      owner: ctx.owner,
      repo: ctx.repo,
      comment_id: trigger.id,
      content,
    });
  } catch (err) {
    log.warn(
      { owner: ctx.owner, repo: ctx.repo, number: ctx.number, content, error: errorMessage(err) },
      "reply: reaction failed",
    );
  }
}

/**
 * Post `text` as the response to the command comment.
 *
 * - Inline diff trigger: a reply inside that thread, with no quote (the
 *   thread already shows what is being answered). If GitHub rejects the
 *   reply, falls back to the quoted comment below.
 * - Anything else: a comment on the issue or PR, opening with
 *   {@link quoteOf}.
 *
 * `opts.inThread: false` forces the comment form for an inline trigger.
 *
 * The caller sanitizes `text`; the quote is the user's own, already public,
 * comment. A failed comment post propagates.
 */
export async function postReply(
  octokit: OctokitLike,
  ctx: ReplyContext,
  text: string,
  opts: { inThread?: boolean } = {},
): Promise<PostedReply> {
  const trigger = ctx.trigger;
  if (trigger !== undefined && (opts.inThread ?? trigger.kind === "review")) {
    try {
      const { data } = await octokit.request(
        "POST /repos/{owner}/{repo}/pulls/{pull_number}/comments/{comment_id}/replies",
        {
          owner: ctx.owner,
          repo: ctx.repo,
          pull_number: ctx.number,
          comment_id: trigger.threadId ?? trigger.id,
          body: text,
        },
      );
      return { id: data?.id ?? 0, kind: "thread", htmlUrl: data?.html_url ?? "" };
    } catch (err) {
      log.warn(
        { owner: ctx.owner, repo: ctx.repo, number: ctx.number, error: errorMessage(err) },
        "reply: thread reply rejected; posting a quoted comment instead",
      );
    }
  }
  const { data } = await octokit.issues.createComment({
    owner: ctx.owner,
    repo: ctx.repo,
    issue_number: ctx.number,
    body: quoteOf(ctx) + text,
  });
  return { id: data?.id ?? 0, kind: "comment", htmlUrl: data?.html_url ?? "" };
}

/**
 * Replace the text of a reply the bot posted earlier (placeholder → answer).
 * A comment keeps its quote; a thread reply has none. Failures propagate.
 */
export async function editReply(
  octokit: OctokitLike,
  ctx: ReplyContext,
  reply: PostedReply,
  text: string,
): Promise<void> {
  if (reply.kind === "thread") {
    await octokit.request("PATCH /repos/{owner}/{repo}/pulls/comments/{comment_id}", {
      owner: ctx.owner,
      repo: ctx.repo,
      comment_id: reply.id,
      body: text,
    });
    return;
  }
  await octokit.request("PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}", {
    owner: ctx.owner,
    repo: ctx.repo,
    comment_id: reply.id,
    body: quoteOf(ctx) + text,
  });
}

/** Delete a reply the bot posted earlier. Failures propagate. */
export async function deleteReply(
  octokit: OctokitLike,
  ctx: ReplyContext,
  reply: PostedReply,
): Promise<void> {
  const route =
    reply.kind === "thread"
      ? "DELETE /repos/{owner}/{repo}/pulls/comments/{comment_id}"
      : "DELETE /repos/{owner}/{repo}/issues/comments/{comment_id}";
  await octokit.request(route, { owner: ctx.owner, repo: ctx.repo, comment_id: reply.id });
}
