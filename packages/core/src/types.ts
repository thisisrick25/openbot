
/**
 * Shared type surface for openbot. All later tasks consume these exact names;
 * treat this file as the contract between @openbot/core and @openbot/app.
 */

/** Trigger mode of a run. */
export type Mode = "review" | "oc";

/** Result of parsing a trigger comment body. */
export type ParsedCommand =
  | { kind: "review" }
  | { kind: "oc"; prompt: string }
  | { kind: "unsupported"; reason: string };

/**
 * The subset of Octokit the engine needs. Tests pass structural mocks;
 * production passes a Probot-authenticated Octokit instance.
 */
/**
 * Structural subset of the Octokit API the engine actually calls. Production
 * passes a Probot-authenticated or token-authenticated Octokit instance (any
 * plugin-augmented Octokit is structurally assignable); tests pass structural
 * mocks. Methods return `{ data }` exactly like Octokit, so destructuring
 * keeps working at every call site. Widened from `Octokit` (@octokit/rest)
 * per the consolidated app review: probot's plugin-augmented instance is not
 * assignable to the bare `Octokit` type, but it satisfies this subset.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- the data payloads are
 * the adapter seam: consumers destructure GitHub's response shapes directly,
 * and structural mocks in tests supply exactly those shapes. */
export interface OctokitLike {
  repos: {
    getContent(params: {
      owner: string;
      repo: string;
      path: string;
      ref: string;
    }): Promise<{ data: any }>;
    getCollaboratorPermissionLevel(params: {
      owner: string;
      repo: string;
      username: string;
    }): Promise<{ data: { permission: string } }>;
    get(params: { owner: string; repo: string }): Promise<{ data: any }>;
  };
  pulls: {
    get(params: { owner: string; repo: string; pull_number: number }): Promise<{ data: any }>;
    listFiles(params: {
      owner: string;
      repo: string;
      pull_number: number;
      per_page: number;
    }): Promise<{ data: any }>;
    createReview(params: {
      owner: string;
      repo: string;
      pull_number: number;
      body: string;
      event: "COMMENT";
      commit_id?: string;
      comments?: ReviewComment[];
    }): Promise<{ data: { html_url?: string } }>;
  };
  issues: {
    get(params: { owner: string; repo: string; issue_number: number }): Promise<{ data: any }>;
    listComments(params: {
      owner: string;
      repo: string;
      issue_number: number;
      per_page: number;
    }): Promise<{ data: any }>;
    createComment(params: {
      owner: string;
      repo: string;
      issue_number: number;
      body: string;
    }): Promise<{ data: { id?: number; html_url?: string } }>;
  };
  /**
   * Raw request escape hatch: the diff media-type fetch, and the reaction,
   * thread-reply, edit and delete endpoints used by the reply poster.
   */
  request(route: string, params?: Record<string, unknown>): Promise<{ data: any }>;
}

/** One inline review comment on the new (RIGHT) side of a PR diff. */
export interface ReviewComment {
  path: string;
  line: number;
  side: "RIGHT";
  body: string;
}

/** Repo-level configuration (`.openbot.yml`), validated with zod later. */
export interface RepoConfig {
  modes: { review: boolean; oc: boolean; auto_review: boolean; triage: boolean; act: boolean };
  model: string;
  max_runs_per_day: number;
  max_diff_bytes: number;
  auto_review_on: string[];
  triage_label_allowlist: string[];
}

/** A comment attached to the trigger context. */
export interface CommentRef {
  author: string;
  body: string;
}

/** Context assembled for a PR job (diff capped at `max_diff_bytes`). */
export interface PrContext {
  number: number;
  title: string;
  body: string;
  author: string;
  headSha: string;
  baseSha: string;
  baseRef: string;
  diff: string;
  files: Array<{ filename: string; patch: string }>;
  truncated: boolean;
  comments: CommentRef[];
}

/** Context assembled for a plain-issue job (`/oc` only). */
export interface IssueContext {
  number: number;
  title: string;
  body: string;
  author: string;
  comments: CommentRef[];
}

/** One agent tool call observed in the OpenCode JSON output. */
export interface ToolCall {
  tool: string;
  denied: boolean;
}

/** Parsed result of one `opencode run --standalone --format json` invocation. */
export interface AgentResult {
  finalText: string;
  toolCalls: ToolCall[];
  exitCode: number;
  usage?: { inputTokens?: number; outputTokens?: number };
  sessionId?: string;
}

/**
 * The comment that carried the command. The bot reacts to it and attaches its
 * response to it (see `poster/reply.ts`).
 */
export interface TriggerComment {
  id: number;
  /**
   * `issue`: a comment on an issue or on a PR's conversation tab (a flat
   * list, no threads). `review`: an inline comment on a PR diff, which has a
   * real reply thread.
   */
  kind: "issue" | "review";
  /** Link to the comment; `""` when the payload carried none. */
  htmlUrl: string;
  /** The comment text, quoted back in replies that are not in a thread. */
  body: string;
  /**
   * For a `review` comment that is itself a reply: the id of the comment
   * that opened the thread. GitHub only accepts replies to that one.
   */
  threadId?: number;
}

/** Identifies and traces a single run end to end. */
export interface RunMeta {
  runId: string;
  installId: number;
  owner: string;
  repo: string;
  kind: "pr" | "issue";
  number: number;
  command: Mode;
  prompt?: string;
  triggerUser: string;
  model: string;
  /**
   * The command comment. When absent (a job queued before this field
   * existed) the engine neither reacts nor posts a placeholder, and posts
   * its result as a new review or comment.
   */
  trigger?: TriggerComment;
}

/** Install-level settings (stored encrypted where needed). */
export interface InstallSettings {
  model: string;
}

/** Result of a posting attempt. */
export type Outcome = { posted: true; htmlUrl: string } | { posted: false; reason: string };
