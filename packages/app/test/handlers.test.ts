/**
 * Task 14 tests: Probot webhook handlers (`createHandlers`) and the queue
 * dispatch wiring (`createDispatch`), dependency-injected with fixture
 * payloads per the P1 plan.
 *
 * Core trigger functions are injected; the "real" implementations are imported
 * RELATIVELY from `@openbot/core` sources so these tests run against core
 * source (same policy as the app vitest alias, without depending on core's
 * package-index re-exports). The end-to-end test additionally drives the real
 * engine (Task 11) with the fake OpenCode double and a local fixture repo.
 */
import { execFile } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pino from "pino";
import type { Context } from "probot";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  OctokitLike,
  Outcome,
  ReadJobInput,
  RepoConfig,
  RunMeta,
} from "@openbot/core";

import { createDispatch, createHandlers, type HandlerDeps } from "../src/handlers.js";
import { Budgets } from "../src/queue/budget.js";
import { JobQueue } from "../src/queue/queue.js";
import { loadEncryptionKey } from "../src/store/crypto.js";
import { openDb, type Database } from "../src/store/db.js";
import { Store } from "../src/store/settings.js";

// Real core implementations for the injected trigger deps (relative to core sources).
import { parseCommand } from "../../core/src/commands.js";
import { checkWriteAccess } from "../../core/src/gate.js";
import { loadRepoConfig } from "../../core/src/config/load.js";

const FAKE_OPENCODE = fileURLToPath(
  new URL("../../core/test/doubles/fake-opencode.mjs", import.meta.url),
);

const CONFIG_PATH = ".github/openbot.yml";
const POINTER_REPLY_FRAGMENT = "/oc"; // the /review-on-issue pointer mentions /oc
const BUDGET_REPLY_FRAGMENT = "daily budget";

type IssueCommentContext = Context<"issue_comment.created">;

let dir: string;
let dbPath: string;

/** Dbs opened during the current test; afterEach closes them (Windows keeps files locked). */
const openDbs: Database[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "openbot-handlers-"));
  dbPath = join(dir, "openbot.db");
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const db of openDbs.splice(0)) {
    try {
      db.close();
    } catch {
      // already closed by the test itself
    }
  }
  rmSync(dir, { recursive: true, force: true });
  delete process.env.OPENCODE_BIN;
});

/** Let pending microtasks (queue dispatch chains) drain. */
async function settle(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

/** Logger that swallows output — keeps test output readable. */
function silentLog(): HandlerDeps["log"] {
  return pino({ level: "silent" });
}

/** GitHub-API-shaped 404 for `repos.getContent` (config file missing). */
function http404(): Error {
  return Object.assign(new Error("Not Found"), { status: 404 });
}

interface MockOctokitOverrides {
  permission?: "admin" | "maintain" | "write" | "read" | "none";
  prBaseRef?: string;
  prHeadRef?: string;
  defaultBranch?: string;
  configYaml?: string;
}

/** Structural Octokit mock (types.ts contract: tests pass structural mocks). */
function makeOctokit(
  overrides: MockOctokitOverrides = {},
): {
  octokit: OctokitLike;
  spies: {
    getCollaboratorPermissionLevel: ReturnType<typeof vi.fn>;
    getContent: ReturnType<typeof vi.fn>;
    reposGet: ReturnType<typeof vi.fn>;
    pullsGet: ReturnType<typeof vi.fn>;
    createComment: ReturnType<typeof vi.fn>;
    createReview: ReturnType<typeof vi.fn>;
  };
} {
  const getCollaboratorPermissionLevel = vi.fn(async () => ({
    data: { permission: overrides.permission ?? "admin" },
  }));
  const getContent = vi.fn(async () => {
    if (overrides.configYaml === undefined) {
      throw http404();
    }
    return {
      data: {
        type: "file",
        encoding: "base64",
        content: Buffer.from(overrides.configYaml, "utf8").toString("base64"),
      },
    };
  });
  const reposGet = vi.fn(async () => ({
    data: { default_branch: overrides.defaultBranch ?? "main" },
  }));
  const pullsGet = vi.fn(async () => ({
    data: {
      number: 7,
      title: "Add feature",
      body: "does the thing",
      user: { login: "author" },
      head: { ref: overrides.prHeadRef ?? "feature", sha: "headshaaaaaaaaaaaaaaaaaaaaa" },
      base: { ref: overrides.prBaseRef ?? "main", sha: "baseshaaaaaaaaaaaaaaaaaaaaa" },
    },
  }));
  const createComment = vi.fn(async () => ({
    data: { id: 1, html_url: "https://github.com/owner/repo/issues/7#issuecomment-1" },
  }));
  const createReview = vi.fn(async () => ({
    data: { html_url: "https://github.com/owner/repo/pull/7#pullrequestreview-1" },
  }));
  const listComments = vi.fn(async () => ({ data: [] }));
  const request = vi.fn(async () => ({ data: "diff --git a/hello.txt b/hello.txt\n" }));

  const octokit = {
    repos: { getContent, get: reposGet, getCollaboratorPermissionLevel },
    pulls: { get: pullsGet, createReview, listFiles: vi.fn(async () => ({ data: [] })) },
    issues: { createComment, listComments },
    request,
  } as unknown as OctokitLike;

  return {
    octokit,
    spies: {
      getCollaboratorPermissionLevel,
      getContent,
      reposGet,
      pullsGet,
      createComment,
      createReview,
    },
  };
}

interface ContextOverrides {
  body: string;
  author?: string;
  authorType?: "User" | "Bot";
  isPr?: boolean;
  /** `null` omits the installation entirely (malformed-payload case). */
  installId?: number | null;
  owner?: string;
  repo?: string;
  number?: number;
  /** `null` omits the comment id and link (malformed-payload case). */
  commentId?: number | null;
}

const COMMENT_ID = 9001;
const COMMENT_URL = `https://github.com/owner/repo/issues/7#issuecomment-${COMMENT_ID}`;

/** The quote a reply opens with when alice's command comment is `body`. */
function quoteFor(body: string): string {
  return `> @alice asked ([link](${COMMENT_URL})):\n> ${body}\n\n`;
}

/** Minimal fixture in the shape probot hands the handler. */
function makeContext(octokit: unknown, overrides: ContextOverrides): IssueCommentContext {
  const issue: Record<string, unknown> = {
    number: overrides.number ?? 7,
    user: { login: overrides.author ?? "alice" },
  };
  if (overrides.isPr === true) {
    issue.pull_request = {};
  }
  return {
    payload: {
      action: "created",
      issue,
      comment: {
        ...(overrides.commentId === null
          ? {}
          : { id: overrides.commentId ?? COMMENT_ID, html_url: COMMENT_URL }),
        body: overrides.body,
        user: { login: overrides.author ?? "alice", type: overrides.authorType ?? "User" },
      },
      repository: {
        name: overrides.repo ?? "repo",
        owner: { login: overrides.owner ?? "owner" },
      },
      installation:
        overrides.installId === null ? undefined : { id: overrides.installId ?? 42 },
    },
    octokit,
  } as unknown as IssueCommentContext;
}

interface BuildOpts {
  octokit: unknown;
  installPerDay?: number;
  runReadJob?: HandlerDeps["runReadJob"];
  resolveWorkspaceDir?: HandlerDeps["resolveWorkspaceDir"];
}

/**
 * Build real Store/Budgets/JobQueue on a fresh temp db, with the real core
 * trigger functions (parseCommand/checkWriteAccess/loadRepoConfig) and the
 * queue dispatch wired through createDispatch. `runReadJob` defaults to a
 * spy double; the end-to-end test substitutes the real engine.
 */
function buildDeps(opts: BuildOpts): {
  deps: HandlerDeps;
  db: Database;
  store: Store;
  queue: JobQueue;
  runJob: ReturnType<typeof vi.fn>;
} {
  const db = openDb(dbPath);
  openDbs.push(db);
  const store = new Store(db, loadEncryptionKey("test-encryption-key"));
  const budgets = new Budgets(db, { installPerDay: opts.installPerDay ?? 50 });
  const runJob =
    opts.runReadJob ?? vi.fn(async (): Promise<Outcome> => ({ posted: true, htmlUrl: "https://x" }));

  const dispatchDeps = {
    log: silentLog(),
    installPerDay: opts.installPerDay ?? 50,
    parseCommand,
    checkWriteAccess,
    loadRepoConfig,
    runReadJob: runJob as HandlerDeps["runReadJob"],
    store,
    budgets,
    getInstallationToken: async () => "x-access-token:fake-installation-token",
    getInstallationOctokit: async () => opts.octokit as OctokitLike,
    resolveWorkspaceDir: opts.resolveWorkspaceDir,
  };
  const queue = new JobQueue(db, {
    dispatch: createDispatch(dispatchDeps),
    concurrencyPerInstall: 1,
  });

  const deps: HandlerDeps = { ...dispatchDeps, queue };
  return { deps, db, store, queue, runJob };
}

/** Committed content of the fixture repo's tracked file. */
const FIXTURE_FILE_CONTENT = "hello openbot\n";

/** git helper (identity pinned so machine git config is never touched). */
async function git(cwd: string, ...args: string[]): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    execFile(
      "git",
      ["-c", "user.name=openbot-test", "-c", "user.email=openbot-test@example.com", ...args],
      { cwd, encoding: "utf8" },
      (err, stdout) => (err !== null ? reject(err) : resolve(stdout.trim())),
    );
  });
}

/** Cheap probe: git-dependent suites skip gracefully when git is absent. */
async function hasGit(): Promise<boolean> {
  return await new Promise<boolean>((resolve) => {
    execFile("git", ["--version"], (err) => resolve(err === null));
  });
}

const gitReady = await hasGit();
// shell:false cannot exec the .mjs double on Windows; the spawn layer is
// exercised on POSIX (see the report note on Task 11's shared constraint).
const canSpawnFake = process.platform !== "win32";

describe("onIssueCommentCreated", () => {
  it("ignores bot-authored comments", async () => {
    const { octokit, spies } = makeOctokit();
    const { deps, queue } = buildDeps({ octokit });
    const { onIssueCommentCreated } = createHandlers(deps);

    await onIssueCommentCreated(
      makeContext(octokit, { body: "/review", author: "openbot-app", authorType: "Bot", isPr: true }),
    );
    await settle();

    expect(spies.getCollaboratorPermissionLevel).not.toHaveBeenCalled();
    expect(spies.createComment).not.toHaveBeenCalled();
    expect(spies.getContent).not.toHaveBeenCalled();
    expect(spies.pullsGet).not.toHaveBeenCalled();
    expect(queue.pendingCount()).toBe(0);
  });

  it("ignores users without write access", async () => {
    const { octokit, spies } = makeOctokit({ permission: "read" });
    const { deps, queue } = buildDeps({ octokit });
    const { onIssueCommentCreated } = createHandlers(deps);

    await onIssueCommentCreated(makeContext(octokit, { body: "/review", isPr: true }));
    await settle();

    expect(spies.getCollaboratorPermissionLevel).toHaveBeenCalledTimes(1);
    expect(spies.getContent).not.toHaveBeenCalled(); // gate runs before any config fetch
    expect(spies.createComment).not.toHaveBeenCalled();
    expect(queue.pendingCount()).toBe(0);
  });

  it("posts pointer reply for /review on an issue", async () => {
    const { octokit, spies } = makeOctokit();
    const { deps, queue } = buildDeps({ octokit });
    const { onIssueCommentCreated } = createHandlers(deps);

    await onIssueCommentCreated(makeContext(octokit, { body: "/review", isPr: false }));
    await settle();

    expect(spies.createComment).toHaveBeenCalledTimes(1);
    const call = spies.createComment.mock.calls[0]?.[0] as { body: string; issue_number: number };
    expect(call.issue_number).toBe(7);
    expect(call.body).toContain(POINTER_REPLY_FRAGMENT);
    expect(spies.getCollaboratorPermissionLevel).not.toHaveBeenCalled(); // pointer is ungated
    expect(queue.pendingCount()).toBe(0);
  });

  it("opens the pointer reply with a quote of the command comment", async () => {
    const { octokit, spies } = makeOctokit();
    const { deps } = buildDeps({ octokit });
    const { onIssueCommentCreated } = createHandlers(deps);

    await onIssueCommentCreated(makeContext(octokit, { body: "/review", isPr: false }));
    await settle();

    const call = spies.createComment.mock.calls[0]?.[0] as { body: string };
    expect(call.body.startsWith(quoteFor("/review"))).toBe(true);
    expect(call.body.slice(quoteFor("/review").length)).toContain(POINTER_REPLY_FRAGMENT);
  });

  it("passes the command comment to the job as its trigger", async () => {
    const { octokit } = makeOctokit();
    const seen: ReadJobInput[] = [];
    const runJob = vi.fn(async (input: ReadJobInput): Promise<Outcome> => {
      seen.push(input);
      return { posted: true, htmlUrl: "https://x" };
    });
    const { deps } = buildDeps({ octokit, runReadJob: runJob });
    const { onIssueCommentCreated } = createHandlers(deps);

    await onIssueCommentCreated(makeContext(octokit, { body: "/oc check the docs", isPr: true }));
    await settle();

    expect(seen[0]?.meta.trigger).toEqual({
      id: COMMENT_ID,
      kind: "issue",
      htmlUrl: COMMENT_URL,
      body: "/oc check the docs",
    });
  });

  it("runs the job without a trigger when the payload has no comment id", async () => {
    const { octokit } = makeOctokit();
    const seen: ReadJobInput[] = [];
    const runJob = vi.fn(async (input: ReadJobInput): Promise<Outcome> => {
      seen.push(input);
      return { posted: true, htmlUrl: "https://x" };
    });
    const { deps } = buildDeps({ octokit, runReadJob: runJob });
    const { onIssueCommentCreated } = createHandlers(deps);

    await onIssueCommentCreated(
      makeContext(octokit, { body: "/oc check the docs", isPr: true, commentId: null }),
    );
    await settle();

    expect(runJob).toHaveBeenCalledTimes(1);
    expect(seen[0]?.meta.trigger).toBeUndefined();
  });

  it("loads repo config from the base ref", async () => {
    const { octokit, spies } = makeOctokit({ prBaseRef: "main", prHeadRef: "feature" });
    const { deps, runJob } = buildDeps({ octokit });
    const { onIssueCommentCreated } = createHandlers(deps);

    await onIssueCommentCreated(makeContext(octokit, { body: "/review", isPr: true }));
    await settle();

    // The PR head is `feature`, but the config load must use the base ref.
    expect(spies.pullsGet).toHaveBeenCalledTimes(1);
    expect(spies.getContent).toHaveBeenCalledWith(
      expect.objectContaining({ owner: "owner", repo: "repo", path: CONFIG_PATH, ref: "main" }),
    );
    expect(spies.createComment).not.toHaveBeenCalled();
    expect(runJob).toHaveBeenCalledTimes(1); // default config enables review → job enqueued + dispatched
  });

  it("loads repo config from the default branch for issue commands", async () => {
    const { octokit, spies } = makeOctokit({ defaultBranch: "trunk" });
    const { deps } = buildDeps({ octokit });
    const { onIssueCommentCreated } = createHandlers(deps);

    await onIssueCommentCreated(makeContext(octokit, { body: "/oc check the docs", isPr: false }));
    await settle();

    expect(spies.reposGet).toHaveBeenCalledTimes(1);
    expect(spies.getContent).toHaveBeenCalledWith(expect.objectContaining({ ref: "trunk" }));
  });

  it("silently ignores runs when the mode is disabled by repo config", async () => {
    const { octokit, spies } = makeOctokit({ configYaml: "modes:\n  review: false\n" });
    const { deps, runJob } = buildDeps({ octokit });
    const { onIssueCommentCreated } = createHandlers(deps);

    await onIssueCommentCreated(makeContext(octokit, { body: "/review", isPr: true }));
    await settle();

    expect(spies.getContent).toHaveBeenCalledTimes(1);
    expect(runJob).not.toHaveBeenCalled();
    expect(spies.createComment).not.toHaveBeenCalled();
  });

  it("ignores comments that are not commands", async () => {
    const { octokit, spies } = makeOctokit();
    const { deps, queue } = buildDeps({ octokit });
    const { onIssueCommentCreated } = createHandlers(deps);

    await onIssueCommentCreated(
      makeContext(octokit, { body: "please take a look at this /reviewquest", isPr: true }),
    );
    await settle();

    expect(spies.getCollaboratorPermissionLevel).not.toHaveBeenCalled();
    expect(spies.createComment).not.toHaveBeenCalled();
    expect(queue.pendingCount()).toBe(0);
  });

  it("ignores payloads without an installation (fail closed)", async () => {
    const { octokit, spies } = makeOctokit();
    const { deps, queue } = buildDeps({ octokit });
    const { onIssueCommentCreated } = createHandlers(deps);

    await onIssueCommentCreated(
      makeContext(octokit, { body: "/review", isPr: true, installId: null }),
    );
    await settle();

    expect(spies.getCollaboratorPermissionLevel).not.toHaveBeenCalled();
    expect(queue.pendingCount()).toBe(0);
  });

  it("enqueues a review job and executes it through the queue (engine dep)", async () => {
    const { octokit, spies } = makeOctokit();
    const seen: ReadJobInput[] = [];
    const runJob = vi.fn(async (input: ReadJobInput): Promise<Outcome> => {
      seen.push(input);
      return { posted: true, htmlUrl: "https://github.com/owner/repo/pull/7#pullrequestreview-1" };
    });
    const { deps, db } = buildDeps({ octokit, runReadJob: runJob });
    const { onIssueCommentCreated } = createHandlers(deps);

    await onIssueCommentCreated(makeContext(octokit, { body: "/review", isPr: true }));
    await settle();

    expect(runJob).toHaveBeenCalledTimes(1);
    const input = seen[0];
    expect(input.meta).toMatchObject({
      installId: 42,
      owner: "owner",
      repo: "repo",
      kind: "pr",
      number: 7,
      command: "review",
      triggerUser: "alice",
    });
    expect(typeof input.meta.runId).toBe("string");
    // Token reaches the engine input only (clone auth); provider env stays clean.
    expect(input.installationToken).toBe("x-access-token:fake-installation-token");
    expect(input.settings).toEqual({ providerEnv: {} });

    expect(spies.createReview).not.toHaveBeenCalled(); // the engine dep owns posting

    const rows = db
      .prepare<[], { status: string; type: string; repo: string }>(
        "SELECT status, type, repo FROM jobs",
      )
      .all();
    expect(rows).toEqual([{ status: "done", type: "review", repo: "owner/repo" }]);

    const usage = db.prepare<[], { runs: number }>("SELECT runs FROM usage").all();
    expect(usage).toEqual([{ runs: 1 }]); // dispatch recorded the completed run
  });

  it("records a FAILED dispatch against the daily budget (no free retries)", async () => {
    const { octokit } = makeOctokit();
    const { deps, db } = buildDeps({
      octokit,
      runReadJob: vi.fn(async (): Promise<Outcome> => {
        throw new Error("engine exploded");
      }),
    });

    deps.queue.enqueue({
      install_id: 42,
      repo: "owner/repo",
      type: "review",
      payload_json: JSON.stringify({
        meta: {
          runId: "failed-run",
          installId: 42,
          owner: "owner",
          repo: "repo",
          kind: "pr",
          number: 7,
          command: "review",
          triggerUser: "alice",
          model: "",
        } satisfies RunMeta,
        config: {
          modes: { review: true, oc: true, auto_review: false, triage: false, act: false },
          model: "",
          max_runs_per_day: 20,
          max_diff_bytes: 100000,
          auto_review_on: [],
          triage_label_allowlist: [],
        } satisfies RepoConfig,
      }),
      result_json: null,
      error: null,
      started_at: null,
      finished_at: null,
    });
    await settle(); // dispatch throws → the queue marks the row failed

    const jobs = db.prepare<[], { status: string }>("SELECT status FROM jobs").all();
    expect(jobs).toEqual([{ status: "failed" }]);
    // The failed attempt still consumed budget — recorded exactly once
    // (review I2: failures must not grant unbounded free retries).
    const usage = db.prepare<[], { runs: number }>("SELECT runs FROM usage").all();
    expect(usage).toEqual([{ runs: 1 }]);
  });

  it("budget-exceeded reply posted once per day", async () => {
    const installPerDay = 2;
    const { octokit, spies } = makeOctokit();
    const { deps } = buildDeps({ octokit, installPerDay });
    const { onIssueCommentCreated } = createHandlers(deps);

    // The install cap is already fully consumed today (two recorded runs).
    deps.budgets.record(42, "owner/repo");
    deps.budgets.record(42, "owner/repo");

    await onIssueCommentCreated(makeContext(octokit, { body: "/oc fix the bug", isPr: false }));
    await onIssueCommentCreated(makeContext(octokit, { body: "/oc fix the bug", isPr: false }));
    await settle();

    expect(spies.createComment).toHaveBeenCalledTimes(1); // reply once, not per comment
    const call = spies.createComment.mock.calls[0]?.[0] as { body: string };
    expect(call.body).toContain(BUDGET_REPLY_FRAGMENT);
    expect(call.body.startsWith(quoteFor("/oc fix the bug"))).toBe(true);
  });
});

describe("end-to-end: real engine through the queue", () => {
  it(
    "enqueues and executes review job (fake binary + fixture repo through the real engine)",
    async (ctx) => {
      // LOUD platform gate (review I4): `shell: false` cannot exec the .mjs
      // fake on Windows, and git must be present. The skip is reported WITH
      // its reason (ctx.skip) instead of a silent registration-time skip —
      // the P1 plan's Task 14 Step 1 mandates this e2e test, so when this
      // fires, run the suite under WSL/CI/POSIX to exercise the real engine.
      ctx.skip(
        !(gitReady && canSpawnFake),
        `plan-mandated e2e skipped on this machine: needs git and a POSIX-style spawn to exec the fake opencode binary ` +
          `(platform=${process.platform}, git=${gitReady ? "found" : "missing"}); run this suite under WSL/CI/POSIX to cover the real-engine path`,
      );
      const { runReadJob } = await import("../../core/src/engine.js");
      const { prepareWorkspace } = await import("../../core/src/workspace/clone.js");

      // Fixture repo: base commit + PR head published as refs/pull/1/head.
      const originDir = join(dir, "origin");
      mkdirSync(originDir, { recursive: true });
      await git(originDir, "init");
      writeFileSync(join(originDir, ".gitattributes"), "* -text\n", "utf8");
      writeFileSync(join(originDir, "hello.txt"), FIXTURE_FILE_CONTENT, "utf8");
      await git(originDir, "add", ".gitattributes", "hello.txt");
      await git(originDir, "commit", "-m", "pr head");
      const pinnedSha = await git(originDir, "rev-parse", "HEAD");
      await git(originDir, "update-ref", "refs/pull/1/head", pinnedSha);

      // Pre-built workspace (the engine receives it via resolveWorkspaceDir).
      const wsDir = join(dir, "workspace");
      await prepareWorkspace({
        repoUrl: originDir.replaceAll("\\", "/"),
        pullNumber: 1,
        headSha: pinnedSha,
        destDir: wsDir,
      });

      // Fake OpenCode double: emit one assistant text event.
      const fakeOutfile = join(dir, "fake-out.json");
      const eventsFile = join(dir, "events.jsonl");
      writeFileSync(
        eventsFile,
        [
          JSON.stringify({ type: "step_start" }),
          JSON.stringify({
            type: "text",
            part: { text: "Approve\nSmall, focused diff with a pinned workspace." },
          }),
          JSON.stringify({ type: "step_finish", part: { tokens: { input: 10, output: 5 } } }),
          "",
        ].join("\n"),
        "utf8",
      );
      chmodSync(FAKE_OPENCODE, 0o755);
      process.env.OPENCODE_BIN = FAKE_OPENCODE;

      const { octokit, spies } = makeOctokit();
      const { deps, db, store } = buildDeps({
        octokit,
        resolveWorkspaceDir: () => wsDir,
        runReadJob: runReadJob as HandlerDeps["runReadJob"],
      });
      // FAKE_* travel as provider env: buildAgentEnv passes non-GITHUB keys through.
      store.setProviderEnv(42, { FAKE_OUTFILE: fakeOutfile, FAKE_EVENTS_FILE: eventsFile });
      const { onIssueCommentCreated } = createHandlers(deps);

      await onIssueCommentCreated(makeContext(octokit, { body: "/review", isPr: true }));
      await settle();

      expect(spies.createReview).toHaveBeenCalledTimes(1);
      const review = spies.createReview.mock.calls[0]?.[0] as { event: string; body: string };
      expect(review.event).toBe("COMMENT");
      expect(review.body.startsWith(quoteFor("/review"))).toBe(true);
      expect(review.body).toContain("Small, focused diff with a pinned workspace.");
      // The placeholder comment is posted while the job runs, then removed.
      expect(spies.createComment).toHaveBeenCalledTimes(1);

      const rows = db.prepare<[], { status: string }>("SELECT status FROM jobs").all();
      expect(rows).toEqual([{ status: "done" }]);
      const usage = db.prepare<[], { runs: number }>("SELECT runs FROM usage").all();
      expect(usage).toEqual([{ runs: 1 }]);
    },
    60_000,
  );
});
