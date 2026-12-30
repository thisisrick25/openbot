/**
 * Probot webhook handlers: the `/review` and `/oc <prompt>` trigger pipeline.
 *
 * `onIssueCommentCreated` implements the Task 14 flow, in order:
 *
 * 1. Bot-authored comments (ours or any other app's) are ignored outright —
 *    the loop-prevention invariant (Review Focus #1).
 * 2. `parseCommand` decides whether the comment is ours. `null` → silent
 *    return; `unsupported` → a pointer reply (ungated, harmless guidance);
 *    otherwise the write gate runs.
 * 3. Write gate: the commenter must have admin/maintain/write. Failure is a
 *    silent return; the gate itself fails closed on API errors.
 * 4. Repo config is loaded from the BASE ref for PR jobs (learned via
 *    `pulls.get` — never the PR's own head) and from the repo's default
 *    branch for plain issues (global constraint).
 * 5. Mode disabled in config → silent return.
 * 6. Budgets: a blocked trigger stays silent unless the INSTALL cap is the
 *    one that just tripped (`installRuns === installPerDay`, i.e. the first
 *    run past the cap that day) — and even then it replies at most once per
 *    PR/issue per UTC day (global constraint).
 * 7. The run is enqueued as a `RunMeta` job that carries the command comment
 *    as its `trigger`; the queue's dispatch ({@link createDispatch}) rebuilds
 *    the engine input, calls `runReadJob`, and records the attempt against
 *    the daily budgets in a `finally` — so FAILED runs (corrupt provider
 *    blob, spawn/clone failure, timeout) count too and never become free
 *    retries (review I2). Engine errors are logged and rethrown so the queue
 *    marks the row `failed`. This module comments nothing from the failure
 *    path; the engine turns its own placeholder into a failure notice.
 *
 * The reaction on the command comment and the placeholder are the engine's
 * job, so they appear when the queued run starts, not when it is enqueued.
 * The pointer and budget replies posted here open with a quote of the
 * command comment.
 *
 * Security invariants:
 * - `getInstallationToken` output flows into `ReadJobInput.installationToken`
 *   ONLY (clone auth inside the engine). It is never logged and never placed
 *   in any environment this module touches.
 * - Every malformed payload, missing installation, or auth/permission error
 *   fails closed: no enqueue, no comment.
 *
 * The core functions (`parseCommand`, `checkWriteAccess`, `loadRepoConfig`,
 * `runReadJob`) are injected via {@link HandlerDeps} — dependency-injected
 * for tests; `createApp.ts` is the production composition root that supplies
 * the real implementations.
 */
import { randomUUID } from "node:crypto";

import type { Logger } from "pino";
import type { Context } from "probot";
import { postReply } from "@openbot/core";
import type {
  Mode,
  OctokitLike,
  Outcome,
  ParsedCommand,
  ReadJobInput,
  ReplyContext,
  RepoConfig,
  RunMeta,
  TriggerComment,
} from "@openbot/core";

import type { Budgets } from "./queue/budget.js";
import type { JobQueue } from "./queue/queue.js";
import type { JobRecord } from "./store/db.js";
import type { Store } from "./store/settings.js";

/** The webhook context this module handles. */
export type IssueCommentCreatedContext = Context<"issue_comment.created">;

/** Handler signature registered by `createApp`. */
export type IssueCommentCreatedHandler = (
  context: IssueCommentCreatedContext,
) => Promise<void>;

/** Queue dispatch function (a `JobQueue` `dispatch` option). */
export type DispatchFn = (job: JobRecord) => Promise<void>;

/**
 * Everything the handlers need, dependency-injected for tests. Production
 * wiring lives in `createApp.ts#depsFromEnv`.
 */
export interface HandlerDeps {
  /** App logger; token values and payloads are never logged through it. */
  log: Logger;
  /** Install-level daily run cap (from `INSTALL_BUDGET_PER_DAY`). */
  installPerDay: number;
  /** Per-job agent deadline in ms (from `JOB_TIMEOUT_MS`), passed to the engine. */
  jobTimeoutMs: number;
  /** Core: comment parser (`null` = not ours). */
  parseCommand(body: string, isPr: boolean): ParsedCommand | null;
  /** Core: unconditional write gate (fails closed). */
  checkWriteAccess(
    octokit: OctokitLike,
    repo: { owner: string; repo: string },
    username: string,
  ): Promise<boolean>;
  /** Core: `.github/openbot.yml` loader (defaults on any failure). */
  loadRepoConfig(
    octokit: OctokitLike,
    repoRef: { owner: string; repo: string; ref: string },
  ): Promise<RepoConfig>;
  /** Core: the read-job engine (Task 11). */
  runReadJob(input: ReadJobInput): Promise<Outcome>;
  /** App: install settings + provider env. */
  store: Pick<Store, "getSettings" | "getProviderEnv">;
  /** App: UTC-day budget counters. */
  budgets: Pick<Budgets, "check" | "record">;
  /** App: persistent job queue. */
  queue: Pick<JobQueue, "enqueue" | "recoverStuck" | "pump">;
  /**
   * GitHub App installation token for clone auth. The token goes into
   * `ReadJobInput.installationToken` ONLY — never into the agent environment
   * and never into logs.
   */
  getInstallationToken(installId: number): Promise<string>;
  /** Installation-authenticated Octokit for the engine's API calls. */
  getInstallationOctokit(installId: number): Promise<OctokitLike>;
  /**
   * Test hook: when set, its return value is passed to the engine as
   * `ReadJobInput.workspaceDir` (production leaves it undefined so the
   * engine prepares a fresh workspace itself).
   */
  resolveWorkspaceDir?(meta: RunMeta): string | undefined;
}

/** Deps the dispatch closure needs (everything except the queue itself). */
export type DispatchDeps = Omit<HandlerDeps, "queue">;

/** Business payload serialized into `jobs.payload_json`. */
interface JobPayload {
  meta: RunMeta;
  /** Repo config snapshot taken from the base ref at trigger time. */
  config: RepoConfig;
}

/**
 * Budget-exceeded reply (posted at most once per PR/issue per UTC day, and
 * only when the install cap is the one that tripped).
 */
function budgetReply(installRuns: number, installPerDay: number): string {
  return (
    `openbot has used its full daily budget for this installation ` +
    `(${installRuns}/${installPerDay} runs today), so this run was not started. ` +
    `Budgets reset at 00:00 UTC.`
  );
}

/**
 * The command comment as the engine's reply target: what it reacts to and
 * quotes. `undefined` when the payload carries no comment id — the run then
 * goes ahead without a reaction, placeholder or quote.
 */
function triggerOf(
  comment: { id?: unknown; html_url?: unknown; body?: unknown } | null | undefined,
): TriggerComment | undefined {
  if (typeof comment?.id !== "number") {
    return undefined;
  }
  return {
    id: comment.id,
    // This handler only sees issue_comment events: issue and PR conversation
    // comments, never inline diff comments.
    kind: "issue",
    htmlUrl: typeof comment.html_url === "string" ? comment.html_url : "",
    body: typeof comment.body === "string" ? comment.body : "",
  };
}

/**
 * Build the webhook handlers. The budget-reply-once markers live in a
 * process-local set keyed by `install|repo#number|utc-day`, which enforces
 * "at most once per PR/issue per UTC day" for the life of the process
 * (restarts within the same day can re-reply once; the installRuns ===
 * installPerDay equality guard bounds that too).
 */
export function createHandlers(deps: HandlerDeps): {
  onIssueCommentCreated: IssueCommentCreatedHandler;
} {
  const budgetReplies = new Set<string>();

  const onIssueCommentCreated: IssueCommentCreatedHandler = async (context) => {
    const payload = context.payload;

    // 1) Loop prevention: our own replies (and any bot's) never retrigger.
    if (payload.comment?.user?.type === "Bot") {
      deps.log.debug(
        { author: payload.comment.user?.login },
        "issue_comment.created: ignoring bot-authored comment",
      );
      return;
    }

    // Identity guard — fail closed on malformed payloads.
    const comment = payload.comment;
    const issue = payload.issue;
    const repository = payload.repository;
    const owner = repository?.owner?.login ?? "";
    const repo = repository?.name ?? "";
    const installId = payload.installation?.id;
    if (
      issue === undefined ||
      repository === undefined ||
      owner === "" ||
      repo === "" ||
      typeof installId !== "number" ||
      typeof issue.number !== "number"
    ) {
      deps.log.warn(
        { owner, repo },
        "issue_comment.created: payload missing issue/repository/installation identity; ignoring",
      );
      return;
    }
    const number = issue.number;
    const isPr = "pull_request" in issue;
    // Probot's plugin-augmented Octokit instance satisfies OctokitLike
    // structurally at runtime; the typing of its `API` intersection hides the
    // namespace endpoint groups from tsc, so the seam is bridged here once.
    const octo = context.octokit as unknown as OctokitLike;

    // 2) Is the comment addressed to us?
    const parsed = deps.parseCommand(comment?.body ?? "", isPr);
    if (parsed === null) {
      return; // not ours — never react
    }

    // Replies posted from here quote the command comment; a failed post
    // propagates to Probot's error handling before any handler state changes.
    const triggerUser = comment?.user?.login ?? "";
    const trigger = triggerOf(comment);
    const replyTo: ReplyContext = { owner, repo, number, triggerUser, trigger };

    if (parsed.kind === "unsupported") {
      // Pointer reply (ungated by design — harmless guidance).
      await postReply(octo, replyTo, parsed.reason);
      return;
    }

    // 3) Unconditional write gate; silent return on denial (fail closed).
    const allowed = await deps.checkWriteAccess(octo, { owner, repo }, triggerUser);
    if (!allowed) {
      deps.log.info(
        { owner, repo, number, triggerUser },
        "issue_comment.created: write gate denied; ignoring",
      );
      return;
    }

    // 4) Repo config from the BASE ref (PR) or default branch (issue).
    let configRef: string;
    if (isPr) {
      const pr = await octo.pulls.get({ owner, repo, pull_number: number });
      configRef = pr.data.base?.ref ?? "";
      deps.log.debug(
        { owner, repo, number, baseRef: configRef },
        "issue_comment.created: resolved PR base ref for config load",
      );
    } else {
      const repoInfo = await octo.repos.get({ owner, repo });
      configRef = repoInfo.data.default_branch;
    }
    const config = await deps.loadRepoConfig(octo, { owner, repo, ref: configRef });

    // 5) Mode disabled → silent return.
    const mode: Mode = parsed.kind === "review" ? "review" : "oc";
    if (!config.modes[mode]) {
      deps.log.info(
        { owner, repo, number, mode },
        "issue_comment.created: mode disabled by repo config; ignoring",
      );
      return;
    }

    // 6) Budgets — reply once per PR/issue per UTC day, only on the first
    //    blocked trigger past the INSTALL cap that day.
    const repoFullName = `${owner}/${repo}`;
    const budget = deps.budgets.check(installId, repoFullName, config.max_runs_per_day);
    if (!budget.allowed) {
      const day = new Date().toISOString().slice(0, 10); // UTC calendar day
      const marker = `${installId}|${repoFullName}#${number}|${day}`;
      if (budget.installRuns === deps.installPerDay && !budgetReplies.has(marker)) {
        await postReply(octo, replyTo, budgetReply(budget.installRuns, deps.installPerDay));
        budgetReplies.add(marker);
      }
      deps.log.warn(
        { owner, repo, number, installRuns: budget.installRuns, repoRuns: budget.repoRuns },
        "issue_comment.created: budget exceeded; run not started",
      );
      return;
    }

    // 7) Enqueue the run. Model: repo config wins, then the install default.
    const settings = deps.store.getSettings(installId);
    const model = config.model !== "" ? config.model : settings.model;
    const meta: RunMeta = {
      runId: randomUUID(),
      installId,
      owner,
      repo,
      kind: isPr ? "pr" : "issue",
      number,
      command: mode,
      prompt: parsed.kind === "oc" ? parsed.prompt : undefined,
      triggerUser,
      model,
      trigger,
    };
    const jobPayload: JobPayload = { meta, config };
    const jobId = deps.queue.enqueue({
      install_id: installId,
      repo: repoFullName,
      type: mode,
      payload_json: JSON.stringify(jobPayload),
      result_json: null,
      error: null,
      started_at: null,
      finished_at: null,
    });
    deps.log.info(
      { runId: meta.runId, jobId, kind: meta.kind, command: mode },
      "issue_comment.created: run enqueued",
    );
  };

  return { onIssueCommentCreated };
}

/** Defensive parse of the serialized {@link JobPayload}; garbage fails the job. */
function parseJobPayload(payloadJson: string): JobPayload {
  let value: unknown;
  try {
    value = JSON.parse(payloadJson) as unknown;
  } catch (err) {
    throw new Error("job payload is not valid JSON", { cause: err });
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("job payload is not an object");
  }
  const { meta, config } = value as { meta?: unknown; config?: unknown };
  if (typeof meta !== "object" || meta === null || typeof config !== "object" || config === null) {
    throw new Error("job payload is missing meta or config");
  }
  return { meta: meta as RunMeta, config: config as RepoConfig };
}

/**
 * Build the queue's `dispatch` closure: rebuild the engine input from the
 * persisted job, run the engine, and record the attempt against the daily
 * budgets. Errors are logged and rethrown so the queue marks the row
 * `failed`. Nothing is commented from here: for a job with a trigger comment
 * the engine has already turned its placeholder into a failure notice. A
 * failure before the engine starts (installation auth, provider key blob) is
 * logged only.
 *
 * Budget accounting (review I2): the attempt is recorded in a `finally`, so
 * a dispatch that throws after the budget check — corrupt provider blob,
 * spawn/clone failure, timeout, sanitizer gate — still consumes budget.
 * Without this, a persistently failing run would grant unbounded free
 * retries while the counters stay at zero. (Triggers BLOCKED by
 * `budgets.check` are never recorded — the record here is for attempts that
 * were allowed to start.)
 *
 * The installation token is fetched per dispatch and handed to the engine
 * for clone auth only; it never reaches a log line or an environment.
 */
export function createDispatch(deps: DispatchDeps): DispatchFn {
  return async (job) => {
    const { meta, config } = parseJobPayload(job.payload_json);
    try {
      const octokit = await deps.getInstallationOctokit(meta.installId);
      // Throws on a corrupted/wrong-key blob — the job then fails closed.
      const providerEnv = deps.store.getProviderEnv(meta.installId);
      const installationToken = await deps.getInstallationToken(meta.installId);
      const workspaceDir = deps.resolveWorkspaceDir?.(meta);
      const input: ReadJobInput = {
        octokit,
        meta,
        config,
        settings: { providerEnv },
        installationToken,
        workspaceDir,
        jobTimeoutMs: deps.jobTimeoutMs,
      };
      const outcome = await deps.runReadJob(input);
      deps.log.info(
        {
          runId: meta.runId,
          jobId: job.id,
          posted: outcome.posted,
          reason: outcome.posted ? undefined : outcome.reason,
        },
        "read job finished",
      );
    } catch (err) {
      deps.log.error({ runId: meta.runId, jobId: job.id, err }, "read job failed");
      throw err;
    } finally {
      // Every allowed attempt — success OR failure — consumes a run so the
      // day's counters reflect reality and failures cannot retry for free.
      deps.budgets.record(meta.installId, job.repo);
    }
  };
}
