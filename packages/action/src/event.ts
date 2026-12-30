/**
 * GitHub Actions event parsing (P2, Action shell).
 *
 * The action is triggered on `issue_comment.created` and
 * `pull_request_review_comment.created`. GitHub writes the full webhook
 * payload to the file named by `GITHUB_EVENT_PATH`; this module normalizes
 * that payload into the single shape the entrypoint needs, or `null` for
 * events this action does not handle (caller exits silently).
 */
import { readFile } from "node:fs/promises";

import type { TriggerComment } from "@openbot/core";

/** Normalized trigger event, ready for command parsing and the engine. */
export interface ActionEvent {
  owner: string;
  repo: string;
  /** True when the trigger lives on a PR (review comment, or issue_comment on a PR). */
  isPr: boolean;
  /** PR or issue number. */
  number: number;
  /** Raw comment body (command parsing happens downstream). */
  commentBody: string;
  /** Login of the user who wrote the comment. */
  triggerUser: string;
  /** Comment id. */
  commentId: number;
  /** The comment to react to and reply to. */
  trigger: TriggerComment;
  /** Engine job kind. */
  kind: "pr" | "issue";
  /** Default branch of the repository (config load ref). */
  defaultBranch: string;
  /** HTTPS clone URL of the base repository. */
  cloneUrl: string;
}

interface CommentPayload {
  id?: number;
  body?: string;
  html_url?: string;
  /** Set on an inline diff comment that replies to another one. */
  in_reply_to_id?: number;
  user?: { login?: string; type?: string } | null;
}

/**
 * Parse the event payload file at `eventPath`.
 *
 * Handled: `issue_comment.created` (issue or PR conversation comment) and
 * `pull_request_review_comment.created`. Everything else → `null`.
 * Malformed payloads → `null` (fail closed; the caller exits silently).
 * Comments written by a bot → `null`, so the bot's own replies (which are
 * not quoted inside an inline diff thread) can never start a run.
 */
export async function parseEventFile(eventPath: string): Promise<ActionEvent | null> {
  let payload: unknown;
  try {
    payload = JSON.parse(await readFile(eventPath, "utf8"));
  } catch {
    return null;
  }
  // The payload JSON does NOT carry the event name — GitHub provides it via
  // the GITHUB_EVENT_NAME env var ("issue_comment") plus payload.action
  // ("created"). Combine them; keep an explicitly-set `event` field (tests).
  if (typeof payload !== "object" || payload === null) return null;
  const p = payload as Record<string, unknown>;
  const existing = typeof p.event === "string" ? p.event : undefined;
  const eventName =
    existing ?? `${process.env.GITHUB_EVENT_NAME ?? ""}.${(p.action as string) ?? ""}`;
  return parseEventPayload({ ...p, event: eventName });
}

/** Pure variant of {@link parseEventFile} over an in-memory payload. */
export function parseEventPayload(payload: unknown): ActionEvent | null {
  if (typeof payload !== "object" || payload === null) return null;
  const p = payload as Record<string, unknown>;
  const event = typeof p.event === "string" ? p.event : "";

  let comment: CommentPayload | undefined;
  let issueLike: Record<string, unknown> | undefined;
  let isPr = false;
  let triggerKind: TriggerComment["kind"] = "issue";

  if (event === "issue_comment.created") {
    comment = p.comment as CommentPayload | undefined;
    issueLike = p.issue as Record<string, unknown> | undefined;
    isPr = issueLike !== undefined && "pull_request" in issueLike;
  } else if (event === "pull_request_review_comment.created") {
    comment = p.comment as CommentPayload | undefined;
    issueLike = p.pull_request as Record<string, unknown> | undefined;
    isPr = true;
    triggerKind = "review";
  } else {
    return null; // unsupported event — the action exits silently
  }

  if (comment === undefined || issueLike === undefined) return null;
  if (comment.user?.type === "Bot") return null;
  // Without an id there is nothing to react or reply to.
  if (typeof comment.id !== "number") return null;
  const body = typeof comment.body === "string" ? comment.body : "";
  const triggerUser = comment.user?.login ?? "";
  const commentId = comment.id;
  const trigger: TriggerComment = {
    id: commentId,
    kind: triggerKind,
    htmlUrl: typeof comment.html_url === "string" ? comment.html_url : "",
    body,
    ...(typeof comment.in_reply_to_id === "number" ? { threadId: comment.in_reply_to_id } : {}),
  };
  const number = typeof issueLike.number === "number" ? issueLike.number : 0;
  if (number <= 0) return null;

  const repository = p.repository as Record<string, unknown> | undefined;
  const fullName = typeof repository?.full_name === "string" ? repository.full_name : "";
  const slash = fullName.indexOf("/");
  const owner = slash > 0 ? fullName.slice(0, slash) : "";
  const repo = slash > 0 ? fullName.slice(slash + 1) : "";
  if (owner === "" || repo === "") return null;

  const defaultBranch =
    typeof repository?.default_branch === "string" ? repository.default_branch : "main";
  const cloneUrl = typeof repository?.clone_url === "string" ? repository.clone_url : "";

  return {
    owner,
    repo,
    isPr,
    number,
    commentBody: body,
    triggerUser,
    commentId,
    trigger,
    kind: isPr ? "pr" : "issue",
    defaultBranch,
    cloneUrl,
  };
}
