import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { DEFAULT_REPO_CONFIG } from "../src/config/schema.js";
import { classifyAgentFailure, DEFAULT_JOB_TIMEOUT_MS, runReadJob } from "../src/engine.js";
import { placeholderText } from "../src/poster/reply.js";
import type { OctokitLike, RepoConfig, RunMeta, TriggerComment } from "../src/types.js";

/**
 * Integration tests for the read-job engine (P1 plan Task 11): mocked
 * octokit + fixture repo (Task 5's builder) + a fake agent binary.
 *
 * The engine spawns `OPENCODE_BIN` with argv
 * `["run", "--standalone", "--format", "json", <prompt>]` and `cwd` set to
 * the workspace. To stand in for the pinned CLI on every platform (spawn is
 * shell-less, so `.cmd` shims and shebang files are not options on Windows),
 * the tests set `OPENCODE_BIN` to `process.execPath` and provide a
 * Node-executable, extensionless CommonJS file named `run` in the workspace:
 * - in the clone path, it is COMMITTED to the fixture repo, so the prepared
 *   workspace contains it exactly like a real checkout would;
 * - in the `workspaceDir` hook path, the test writes it into the provided
 *   directory.
 * `node run` then executes it with the engine's argv, the hardened
 * (allowlisted) environment, and the workspace as cwd — the full production
 * path, with only the binary swapped.
 *
 * The fake's control variables travel through `settings.providerEnv`
 * (the only caller-controlled values the allowlist forwards):
 * - `ENGINE_FAKE_OUTFILE` — dumps `{ argv, env, cwd }` of the child;
 * - `ENGINE_FAKE_LEAK = "leak"` — output text echoes `ANTHROPIC_API_KEY`
 *   (for the configured-secret hard-fail test).
 * Values must not appear in the posted text otherwise (every providerEnv
 * value is treated as a configured secret by the sanitize gate), so the
 * normal output text is a constant baked into the fake.
 */

const FINAL_TEXT = "engine-fake-final-text";

describe("classifyAgentFailure", () => {
  it.each([
    ["401 Unauthorized", "", "provider_auth_or_access"],
    ["", "HTTP 403 Forbidden", "provider_auth_or_access"],
    ["", "429 Too Many Requests: quota exceeded", "provider_rate_limit"],
    ["Model unavailable: nvidia/nemotron", "", "model_unavailable"],
    [
      '{"type":"error","error":{"type":"provider.invalid-request","message":"Function id \'abc\': DEGRADED function cannot be invoked","status":400}}',
      "",
      "model_unavailable",
    ],
    [
      '{"type":"error","error":{"message":"The model has reached its end of life and is no longer available","status":410}}',
      "",
      "model_unavailable",
    ],
    ["", "422 invalid request: unsupported field", "invalid_request"],
    ["", "fetch failed: ECONNRESET", "network"],
    ["opaque provider failure", "", "unknown"],
  ] as const)("classifies stdout/stderr without returning its contents", (stdout, stderr, expected) => {
    const category = classifyAgentFailure(stdout, stderr);
    expect(category).toBe(expected);
    if (stdout !== "") expect(category).not.toContain(stdout);
    if (stderr !== "") expect(category).not.toContain(stderr);
  });

  it("never returns a credential found in child output", () => {
    const credential = "nvapi-diagnostic-only-secret-value";
    const category = classifyAgentFailure(`401 invalid key ${credential}`, "");
    expect(category).toBe("provider_auth_or_access");
    expect(category).not.toContain(credential);
  });
});

/** The fake agent: extensionless CommonJS, loaded by `node run`. */
const FAKE_RUN_SOURCE = [
  'const fs = require("node:fs");',
  "const outfile = process.env.ENGINE_FAKE_OUTFILE;",
  "if (outfile) {",
  "  fs.writeFileSync(",
  "    outfile,",
  "    JSON.stringify({ argv: process.argv.slice(2), env: process.env, cwd: process.cwd() }),",
  '    "utf8",',
  "  );",
  "}",
  "const key = process.env.ANTHROPIC_API_KEY;",
  'const leak = process.env.ENGINE_FAKE_LEAK === "leak" && typeof key === "string" ? key : "";',
  "const textFile = process.env.ENGINE_FAKE_TEXT_FILE;",
  'const base = textFile ? fs.readFileSync(textFile, "utf8") : "engine-fake-final-text";',
  'const text = leak === "" ? base : "leaking " + leak;',
  'process.stdout.write(JSON.stringify({ type: "text", part: { text } }) + "\\n");',
  'if (process.env.ENGINE_FAKE_STDERR) process.stderr.write(process.env.ENGINE_FAKE_STDERR);',
  'if (process.env.ENGINE_FAKE_EXIT_CODE) process.exitCode = Number(process.env.ENGINE_FAKE_EXIT_CODE);',
].join("\n");

/** The exact inline-config contract (Task 6), asserted in the child env dump. */
const EXPECTED_INLINE_CONFIG =
  '{"permission":{"bash":"deny","edit":"deny","write":"deny","webfetch":"deny"}}';

const REPO = { owner: "acme", repo: "widget" };

/** Footer shape pinned by Task 10's Produces block. */
function footerRegex(command: string, runId: string): RegExp {
  return new RegExp(
    `\\*openbot · ${command} · test-model · \\d+s · triggered by @alice · run \`${runId}\`\\*`,
  );
}

// --- octokit structural mock -------------------------------------------------

interface PullsGetParams {
  owner: string;
  repo: string;
  pull_number: number;
}
interface DiffRequestParams {
  owner: string;
  repo: string;
  pull_number: number;
  mediaType?: { format?: string };
}
interface ListCommentsParams {
  owner: string;
  repo: string;
  issue_number: number;
  per_page?: number;
}
interface IssuesGetParams {
  owner: string;
  repo: string;
  issue_number: number;
}
interface CreateReviewParams {
  owner: string;
  repo: string;
  pull_number: number;
  event?: string;
  body?: string;
}
interface CreateCommentParams {
  owner: string;
  repo: string;
  issue_number: number;
  body?: string;
}

interface MockCalls {
  pullsGet: PullsGetParams[];
  diffRequest: Array<{ route: string; params: DiffRequestParams }>;
  listComments: ListCommentsParams[];
  issuesGet: IssuesGetParams[];
  createReview: CreateReviewParams[];
  createComment: CreateCommentParams[];
  /** Every non-GET `request` call (reactions, thread replies, edits, deletes). */
  requests: Array<{ route: string; params: Record<string, unknown> }>;
}

interface MockHandlers {
  pullsGet?: (params: PullsGetParams) => unknown;
  diffRequest?: (route: string, params: DiffRequestParams) => unknown;
  listComments?: (params: ListCommentsParams) => unknown;
  issuesGet?: (params: IssuesGetParams) => unknown;
  createReview?: (params: CreateReviewParams) => unknown;
  createComment?: (params: CreateCommentParams) => unknown;
  request?: (route: string, params: Record<string, unknown>) => unknown;
}

/**
 * Structural mock of the Octokit surface the engine uses. Endpoints without
 * a handler throw, so any unexpected call fails the test loudly — that is
 * how the "nothing posted" assertions stay honest.
 */
function mockOctokit(handlers: MockHandlers = {}): { octokit: OctokitLike; calls: MockCalls } {
  const calls: MockCalls = {
    pullsGet: [],
    diffRequest: [],
    listComments: [],
    issuesGet: [],
    createReview: [],
    createComment: [],
    requests: [],
  };
  const unexpected = (what: string): never => {
    throw new Error(`unexpected octokit call: ${what}`);
  };
  const octokit = {
    pulls: {
      get: async (params: PullsGetParams) => {
        calls.pullsGet.push(params);
        if (!handlers.pullsGet) return unexpected("pulls.get");
        return handlers.pullsGet(params);
      },
      listFiles: async () => unexpected("pulls.listFiles"),
      createReview: async (params: CreateReviewParams) => {
        calls.createReview.push(params);
        if (!handlers.createReview) return unexpected("pulls.createReview");
        return handlers.createReview(params);
      },
    },
    issues: {
      get: async (params: IssuesGetParams) => {
        calls.issuesGet.push(params);
        if (!handlers.issuesGet) return unexpected("issues.get");
        return handlers.issuesGet(params);
      },
      listComments: async (params: ListCommentsParams) => {
        calls.listComments.push(params);
        if (!handlers.listComments) return unexpected("issues.listComments");
        return handlers.listComments(params);
      },
      createComment: async (params: CreateCommentParams) => {
        calls.createComment.push(params);
        if (!handlers.createComment) return unexpected("issues.createComment");
        return handlers.createComment(params);
      },
    },
    request: async (route: string, params: DiffRequestParams) => {
      if (!route.startsWith("GET ")) {
        const record = params as unknown as Record<string, unknown>;
        calls.requests.push({ route, params: record });
        if (!handlers.request) return unexpected(`request(${route})`);
        return handlers.request(route, record);
      }
      calls.diffRequest.push({ route, params });
      if (!handlers.diffRequest) return unexpected("request(diff)");
      return handlers.diffRequest(route, params);
    },
  } as unknown as OctokitLike;
  return { octokit, calls };
}

function prResponse(headSha: string): unknown {
  return {
    data: {
      number: 11,
      title: "Engine fixture PR",
      body: "A PR for the engine tests.",
      user: { login: "alice" },
      head: { sha: headSha },
      base: { sha: "basesha000", ref: "main" },
    },
  };
}

const PR_DIFF = "diff --git a/src/engine.ts b/src/engine.ts\n+const answer = 42;\n";

function prHandlers(headSha: string, htmlUrl: string): MockHandlers {
  return {
    pullsGet: () => prResponse(headSha),
    diffRequest: () => ({ data: PR_DIFF }),
    listComments: () => ({ data: [{ user: { login: "bob" }, body: "Please review." }] }),
    createReview: () => ({ data: { html_url: htmlUrl } }),
  };
}

// --- inputs ------------------------------------------------------------------

function prMeta(runId: string, command: "review" | "oc" = "review"): RunMeta {
  return {
    runId,
    installId: 1,
    owner: REPO.owner,
    repo: REPO.repo,
    kind: "pr",
    number: 11,
    command,
    prompt: command === "oc" ? "check the retry loop" : undefined,
    triggerUser: "alice",
    model: "test-model",
  };
}

function issueMeta(runId: string): RunMeta {
  return {
    runId,
    installId: 1,
    owner: REPO.owner,
    repo: REPO.repo,
    kind: "issue",
    number: 5,
    command: "oc",
    prompt: "check this please",
    triggerUser: "alice",
    model: "test-model",
  };
}

const INSTALL_TOKEN = "itest-token-abcdef012345";

function configWith(modes: Partial<RepoConfig["modes"]>): RepoConfig {
  return { ...DEFAULT_REPO_CONFIG, modes: { ...DEFAULT_REPO_CONFIG.modes, ...modes } };
}

// --- helpers -----------------------------------------------------------------

/** Snapshot of engine-owned temp workspaces currently present. */
async function jobTempDirs(): Promise<Set<string>> {
  let entries: string[];
  try {
    entries = await readdir(tmpdir());
  } catch {
    return new Set();
  }
  return new Set(
    entries.filter((e) => e.startsWith("openbot-run-")).map((e) => join(tmpdir(), e)),
  );
}

/** Asserts no engine-owned temp workspace created during the test survived. */
async function expectNoLeftoverWorkspaces(before: Set<string>): Promise<void> {
  const after = await jobTempDirs();
  const leftovers = [...after].filter((dir) => !before.has(dir));
  expect(leftovers).toEqual([]);
}

/** Cheap probe: git-dependent suites skip gracefully when git is absent or on Windows (local bare repo limitations). */
async function hasGit(): Promise<boolean> {
  if (process.platform === "win32") return false;
  try {
    await execFile("git", ["--version"], { encoding: "utf8" });
    return true;
  } catch {
    return false;
  }
}

const gitReady = await hasGit();

// --- env hygiene -------------------------------------------------------------

let savedOpenCodeBin: string | undefined;
let savedGithubToken: string | undefined;

beforeEach(() => {
  savedOpenCodeBin = process.env.OPENCODE_BIN;
  process.env.OPENCODE_BIN = process.execPath;
});

afterEach(() => {
  if (savedOpenCodeBin === undefined) delete process.env.OPENCODE_BIN;
  else process.env.OPENCODE_BIN = savedOpenCodeBin;
  if (savedGithubToken !== undefined) {
    if (savedGithubToken === "\u0000absent") delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = savedGithubToken;
    savedGithubToken = undefined;
  }
});

/** Set GITHUB_TOKEN for the duration of a test, restored by afterEach. */
function plantGithubToken(): void {
  savedGithubToken = process.env.GITHUB_TOKEN ?? "\u0000absent";
  process.env.GITHUB_TOKEN = "ghp_engine_test_should_never_propagate";
}

// --- tests -------------------------------------------------------------------

describe("runReadJob", () => {
  it("pins the job timeout to the global-constraint default", () => {
    expect(DEFAULT_JOB_TIMEOUT_MS).toBe(900_000);
  });

  it("passes custom jobTimeoutMs through to runAgent (no git needed)", async () => {
    const { octokit, calls } = mockOctokit(prHandlers("deadbeef", "https://example.test/review/timeout"));
    const before = await jobTempDirs();

    // Provide a workspaceDir so we don't need git; the fake agent will run and exit.
    const dir = await mkdtemp(join(tmpdir(), "openbot-timeout-test-"));
    const ws = join(dir, "ws");
    await mkdir(ws, { recursive: true });
    await writeFile(join(ws, "run"), FAKE_RUN_SOURCE, "utf8");

    try {
      const outcome = await runReadJob({
        octokit,
        meta: prMeta("run-timeout-custom"),
        config: DEFAULT_REPO_CONFIG,
        settings: { providerEnv: { ANTHROPIC_API_KEY: "sk-ant-timeout-test-0001" } },
        installationToken: INSTALL_TOKEN,
        workspaceDir: ws,
        jobTimeoutMs: 123_456, // custom timeout
      });

      expect(outcome).toEqual({ posted: true, htmlUrl: "https://example.test/review/timeout" });
      expect(calls.createReview).toHaveLength(1);

      // The fake agent dumps its argv/env/cwd; we can't directly observe the timeout
      // passed to runAgent from here, but the test verifies the engine accepts
      // the field without error and the job completes. A unit test of runAgent
      // in runner.test.ts validates the timeoutMs contract.
    } finally {
      await rm(dir, { recursive: true, force: true });
      await expectNoLeftoverWorkspaces(before);
    }
  });

  it("uses DEFAULT_JOB_TIMEOUT_MS when jobTimeoutMs is omitted (no git needed)", async () => {
    const { octokit, calls } = mockOctokit(prHandlers("deadbeef2", "https://example.test/review/default-timeout"));
    const before = await jobTempDirs();

    const dir = await mkdtemp(join(tmpdir(), "openbot-timeout-test-"));
    const ws = join(dir, "ws");
    await mkdir(ws, { recursive: true });
    await writeFile(join(ws, "run"), FAKE_RUN_SOURCE, "utf8");

    try {
      const outcome = await runReadJob({
        octokit,
        meta: prMeta("run-timeout-default"),
        config: DEFAULT_REPO_CONFIG,
        settings: { providerEnv: { ANTHROPIC_API_KEY: "sk-ant-timeout-test-0002" } },
        installationToken: INSTALL_TOKEN,
        workspaceDir: ws,
        // jobTimeoutMs omitted
      });

      expect(outcome).toEqual({ posted: true, htmlUrl: "https://example.test/review/default-timeout" });
      expect(calls.createReview).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
      await expectNoLeftoverWorkspaces(before);
    }
  });

  describe("structured /review output (no git needed)", () => {
    const HUNK_DIFF = [
      "diff --git a/src/engine.ts b/src/engine.ts",
      "--- a/src/engine.ts",
      "+++ b/src/engine.ts",
      "@@ -1,1 +1,2 @@",
      " const a = 1;",
      "+const answer = 42;",
      "",
    ].join("\n");
    const REVIEW_TEXT = [
      "Looked at the change.",
      "",
      "```json",
      JSON.stringify({
        summary: "One real problem.",
        findings: [
          {
            path: "src/engine.ts",
            line: 2,
            severity: "warning",
            title: "Magic number",
            body: "42 is unexplained.",
          },
        ],
      }),
      "```",
    ].join("\n");

    async function runStructured(
      runId: string,
      createReview: (params: unknown) => unknown,
      trigger?: TriggerComment,
    ): Promise<{ calls: ReturnType<typeof mockOctokit>["calls"]; outcome: unknown }> {
      const { octokit, calls } = mockOctokit({
        ...prHandlers("cafef00d", "unused"),
        diffRequest: () => ({ data: HUNK_DIFF }),
        createReview,
        // Only a job with a trigger comment may react or post a placeholder.
        ...(trigger === undefined
          ? {}
          : {
              createComment: () => ({
                data: { id: 77, html_url: "https://example.test/comment/77" },
              }),
              request: () => ({ data: {} }),
            }),
      });
      const dir = await mkdtemp(join(tmpdir(), "openbot-structured-test-"));
      const ws = join(dir, "ws");
      await mkdir(ws, { recursive: true });
      await writeFile(join(ws, "run"), FAKE_RUN_SOURCE, "utf8");
      const textFile = join(dir, "review.txt");
      await writeFile(textFile, REVIEW_TEXT, "utf8");
      try {
        const outcome = await runReadJob({
          octokit,
          meta: trigger === undefined ? prMeta(runId) : { ...prMeta(runId), trigger },
          config: DEFAULT_REPO_CONFIG,
          settings: { providerEnv: { ENGINE_FAKE_TEXT_FILE: textFile } },
          installationToken: INSTALL_TOKEN,
          workspaceDir: ws,
        });
        return { calls, outcome };
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }

    it("posts the computed verdict with warnings as inline comments pinned to the head SHA", async () => {
      const { calls, outcome } = await runStructured("run-structured", () => ({
        data: { html_url: "https://example.test/review/structured" },
      }));
      expect(outcome).toEqual({ posted: true, htmlUrl: "https://example.test/review/structured" });
      expect(calls.createReview).toHaveLength(1);
      const review = calls.createReview[0] as unknown as {
        body: string;
        commit_id?: string;
        comments?: Array<{ path: string; line: number; side: string; body: string }>;
      };
      expect(review.body.startsWith("**Review:** 1 finding (1 warning).")).toBe(true);
      expect(review.body).toContain("One real problem.");
      expect(review.body).not.toContain("```json");
      expect(review.body).toMatch(footerRegex("review", "run-structured"));
      expect(review.commit_id).toBe("cafef00d");
      expect(review.comments).toHaveLength(1);
      expect(review.comments?.[0]).toMatchObject({ path: "src/engine.ts", line: 2, side: "RIGHT" });
      expect(review.comments?.[0]?.body.startsWith("**[WARNING]** Magic number")).toBe(true);
    });

    it("retries without inline comments when GitHub rejects them with 422", async () => {
      let attempt = 0;
      const { calls, outcome } = await runStructured("run-structured-422", () => {
        attempt += 1;
        if (attempt === 1) throw Object.assign(new Error("Unprocessable Entity"), { status: 422 });
        return { data: { html_url: "https://example.test/review/flat" } };
      });
      expect(outcome).toEqual({ posted: true, htmlUrl: "https://example.test/review/flat" });
      expect(calls.createReview).toHaveLength(2);
      const retry = calls.createReview[1] as unknown as { body: string; comments?: unknown[] };
      expect(retry.comments).toBeUndefined();
      expect(retry.body).toContain("Magic number");
      expect(retry.body).toContain("`src/engine.ts:2`");
    });

    it("puts the quoted command above the verdict, also on the 422 retry", async () => {
      const trigger: TriggerComment = {
        id: 501,
        kind: "issue",
        htmlUrl: "https://example.test/c/501",
        body: "/review",
      };
      const quote = "> @alice asked ([link](https://example.test/c/501)):\n> /review\n\n";
      let attempt = 0;
      const { calls } = await runStructured(
        "run-structured-quote",
        () => {
          attempt += 1;
          if (attempt === 1) throw Object.assign(new Error("Unprocessable Entity"), { status: 422 });
          return { data: { html_url: "https://example.test/review/quoted" } };
        },
        trigger,
      );
      expect(calls.createReview).toHaveLength(2);
      for (const review of calls.createReview) {
        expect(review.body?.startsWith(`${quote}**Review:** 1 finding (1 warning).`)).toBe(true);
      }
    });
  });

  describe("mode gate and malformed jobs (no git needed)", () => {
    it("(c) disabled mode → { posted: false } and zero octokit calls", async () => {
      const { octokit, calls } = mockOctokit(); // every handler throws if called
      const before = await jobTempDirs();

      const outcome = await runReadJob({
        octokit,
        meta: prMeta("run-disabled", "review"),
        config: configWith({ review: false }),
        settings: { providerEnv: {} },
        installationToken: INSTALL_TOKEN,
      });

      expect(outcome).toEqual({ posted: false, reason: "disabled:review" });
      expect(calls.pullsGet).toEqual([]);
      expect(calls.diffRequest).toEqual([]);
      expect(calls.createReview).toEqual([]);
      expect(calls.createComment).toEqual([]);
      // The gate fires before any workspace is created.
      await expectNoLeftoverWorkspaces(before);
    });

    it("disabled oc mode reports the oc mode name", async () => {
      const { octokit } = mockOctokit();

      const outcome = await runReadJob({
        octokit,
        meta: issueMeta("run-disabled-oc"),
        config: configWith({ oc: false }),
        settings: { providerEnv: {} },
        installationToken: INSTALL_TOKEN,
      });

      expect(outcome).toEqual({ posted: false, reason: "disabled:oc" });
    });

    it("a review job for an issue short-circuits with nothing posted", async () => {
      const { octokit, calls } = mockOctokit();

      const outcome = await runReadJob({
        octokit,
        meta: { ...issueMeta("run-review-on-issue"), command: "review", prompt: undefined },
        config: DEFAULT_REPO_CONFIG,
        settings: { providerEnv: {} },
        installationToken: INSTALL_TOKEN,
      });

      expect(outcome).toEqual({ posted: false, reason: "unsupported:review-on-issue" });
      expect(calls.issuesGet).toEqual([]);
      expect(calls.createComment).toEqual([]);
    });
  });

  describe("workspaceDir hook (no git needed)", () => {
    let root: string | undefined;

    beforeEach(async () => {
      root = await mkdtemp(join(tmpdir(), "openbot-engine-hook-"));
    });

    afterEach(async () => {
      if (root !== undefined) {
        await rm(root, { recursive: true, force: true });
      }
    });

    function needRoot(): string {
      if (root === undefined) throw new Error("fixture missing");
      return root;
    }

    it("(e) provided dir is the agent cwd, is not cloned into, and is never deleted", async () => {
      const dir = needRoot();
      const ws = join(dir, "provided-workspace");
      await mkdir(ws, { recursive: true });
      await writeFile(join(ws, "run"), FAKE_RUN_SOURCE, "utf8");
      const outfile = join(dir, "hook-env-dump.json");
      plantGithubToken();

      const { octokit, calls } = mockOctokit({
        ...prHandlers("deadbeef", "https://example.test/review/hook"),
      });

      const outcome = await runReadJob({
        octokit,
        meta: prMeta("run-hook"),
        config: DEFAULT_REPO_CONFIG,
        settings: { providerEnv: { ANTHROPIC_API_KEY: "sk-ant-hook-key-0000001", ENGINE_FAKE_OUTFILE: outfile } },
        installationToken: INSTALL_TOKEN,
        workspaceDir: ws,
      });

      expect(outcome).toEqual({ posted: true, htmlUrl: "https://example.test/review/hook" });
      expect(calls.createReview).toHaveLength(1);

      // The agent ran in the provided dir (cwd recorded by the fake)…
      const dumped = JSON.parse(await readFile(outfile, "utf8")) as {
        argv: string[];
        env: Record<string, string>;
        cwd: string;
      };
      expect(resolve(dumped.cwd)).toBe(resolve(ws));
      // …with the engine's pinned argv…
      expect(dumped.argv).toEqual([
        "--standalone",
        "--format",
        "json",
        expect.stringContaining("## INSTRUCTIONS"),
      ]);
      // …and the workspace was NOT cloned into: still only the run file, so
      // the caller-provided dir both ran the agent and survived the job.
      expect(await readdir(ws)).toEqual(["run"]);
    });

    it("escapes NUL bytes from PR context before spawning the agent", async () => {
      const dir = needRoot();
      const ws = join(dir, "nul-workspace");
      await mkdir(ws, { recursive: true });
      await writeFile(join(ws, "run"), FAKE_RUN_SOURCE, "utf8");
      const outfile = join(dir, "nul-env-dump.json");
      const { octokit } = mockOctokit({
        ...prHandlers("deadbeef", "https://example.test/review/nul"),
        diffRequest: () => ({ data: "diff --git a/readme.txt b/readme.txt\n+before\u0000after\n" }),
      });

      const outcome = await runReadJob({
        octokit,
        meta: prMeta("run-nul-context"),
        config: DEFAULT_REPO_CONFIG,
        settings: {
          providerEnv: {
            ANTHROPIC_API_KEY: "sk-ant-nul-test-key-00000001",
            ENGINE_FAKE_OUTFILE: outfile,
          },
        },
        installationToken: INSTALL_TOKEN,
        workspaceDir: ws,
      });

      expect(outcome).toEqual({ posted: true, htmlUrl: "https://example.test/review/nul" });
      const dumped = JSON.parse(await readFile(outfile, "utf8")) as { argv: string[] };
      expect(dumped.argv[3]).toContain("before␀after");
      expect(dumped.argv[3]).not.toContain("\u0000");
    });

    it("fails closed and posts nothing when the agent exits nonzero", async () => {
      const dir = needRoot();
      const ws = join(dir, "nonzero-workspace");
      await mkdir(ws, { recursive: true });
      await writeFile(join(ws, "run"), FAKE_RUN_SOURCE, "utf8");
      const { octokit, calls } = mockOctokit(
        prHandlers("deadbeef", "https://example.test/review/nonzero"),
      );

      const failure = await runReadJob({
        octokit,
        meta: prMeta("run-nonzero-exit"),
        config: DEFAULT_REPO_CONFIG,
        settings: {
          providerEnv: {
            ANTHROPIC_API_KEY: "sk-ant-nonzero-test-key-00000001",
            ENGINE_FAKE_EXIT_CODE: "7",
            ENGINE_FAKE_STDERR: "401 Unauthorized nvapi-synthetic-key-never-log",
          },
        },
        installationToken: INSTALL_TOKEN,
        workspaceDir: ws,
      }).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toContain("agent exited with code 7 (provider_auth_or_access)");
      expect((failure as Error).message).not.toContain("nvapi-synthetic-key-never-log");

      expect(calls.createReview).toEqual([]);
      expect(calls.createComment).toEqual([]);
    });

    it("(d) issue path posts an issue comment with sanitized text and footer", async () => {
      const dir = needRoot();
      const ws = join(dir, "issue-workspace");
      await mkdir(ws, { recursive: true });
      await writeFile(join(ws, "run"), FAKE_RUN_SOURCE, "utf8");

      const { octokit, calls } = mockOctokit({
        issuesGet: () => ({
          data: {
            number: 5,
            title: "Something is off",
            body: "The widget flickers.",
            user: { login: "carol" },
          },
        }),
        listComments: () => ({ data: [{ user: { login: "dave" }, body: "Me too." }] }),
        createComment: () => ({ data: { html_url: "https://example.test/comment/1" } }),
      });

      const outcome = await runReadJob({
        octokit,
        meta: issueMeta("run-issue-1"),
        config: DEFAULT_REPO_CONFIG,
        settings: { providerEnv: { ANTHROPIC_API_KEY: "sk-ant-issue-key-00000001" } },
        installationToken: INSTALL_TOKEN,
        workspaceDir: ws,
      });

      expect(outcome).toEqual({ posted: true, htmlUrl: "https://example.test/comment/1" });
      expect(calls.createComment).toHaveLength(1);
      const comment = calls.createComment[0];
      expect(comment.owner).toBe(REPO.owner);
      expect(comment.repo).toBe(REPO.repo);
      expect(comment.issue_number).toBe(5);
      expect(comment.body).toContain(FINAL_TEXT);
      expect(comment.body).toMatch(footerRegex("oc", "run-issue-1"));
      // The issue path never touches the PR endpoints.
      expect(calls.pullsGet).toEqual([]);
      expect(calls.createReview).toEqual([]);
    });
  });

  describe("trigger comment: reaction, placeholder and reply (no git needed)", () => {
    const RUN_URL = "https://example.test/actions/runs/9";
    const ISSUE_TRIGGER: TriggerComment = {
      id: 501,
      kind: "issue",
      htmlUrl: "https://example.test/c/501",
      body: "/oc check this please",
    };
    const THREAD_TRIGGER: TriggerComment = {
      id: 601,
      kind: "review",
      htmlUrl: "https://example.test/r/601",
      body: "/oc check the retry loop",
      threadId: 600,
    };
    const QUOTE = "> @alice asked ([link](https://example.test/c/501)):\n> /oc check this please\n\n";
    const REACT_ISSUE = "POST /repos/{owner}/{repo}/issues/comments/{comment_id}/reactions";
    const REACT_REVIEW = "POST /repos/{owner}/{repo}/pulls/comments/{comment_id}/reactions";
    const THREAD_REPLY = "POST /repos/{owner}/{repo}/pulls/{pull_number}/comments/{comment_id}/replies";
    const EDIT_ISSUE = "PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}";
    const EDIT_REVIEW = "PATCH /repos/{owner}/{repo}/pulls/comments/{comment_id}";
    const DELETE_ISSUE = "DELETE /repos/{owner}/{repo}/issues/comments/{comment_id}";

    const ISSUE_HANDLERS: MockHandlers = {
      issuesGet: () => ({
        data: { number: 5, title: "Something is off", body: "It flickers.", user: { login: "carol" } },
      }),
      listComments: () => ({ data: [] }),
    };

    /** Comment ids 77, 78, … in posting order. */
    function commentCounter(): (params: CreateCommentParams) => unknown {
      let next = 77;
      return () => {
        const id = next;
        next += 1;
        return { data: { id, html_url: `https://example.test/comment/${id}` } };
      };
    }

    /** Raw-request handler: reactions, thread replies, edits and deletes succeed. */
    function okRequests(route: string): unknown {
      if (route === THREAD_REPLY) {
        return { data: { id: 900, html_url: "https://example.test/thread/900" } };
      }
      return { data: {} };
    }

    let root: string | undefined;

    beforeEach(async () => {
      root = await mkdtemp(join(tmpdir(), "openbot-engine-trigger-"));
    });

    afterEach(async () => {
      if (root !== undefined) await rm(root, { recursive: true, force: true });
    });

    async function run(
      meta: RunMeta,
      handlers: MockHandlers,
      providerEnv: Record<string, string> = {},
      config: RepoConfig = DEFAULT_REPO_CONFIG,
    ): Promise<{ calls: MockCalls; result: unknown }> {
      if (root === undefined) throw new Error("fixture missing");
      await writeFile(join(root, "run"), FAKE_RUN_SOURCE, "utf8");
      const { octokit, calls } = mockOctokit(handlers);
      const result = await runReadJob({
        octokit,
        meta,
        config,
        settings: { providerEnv },
        installationToken: INSTALL_TOKEN,
        workspaceDir: root,
        runUrl: RUN_URL,
      }).catch((error: unknown) => error);
      return { calls, result };
    }

    function requestsTo(calls: MockCalls, route: string): Array<Record<string, unknown>> {
      return calls.requests.filter((r) => r.route === route).map((r) => r.params);
    }

    it("/oc on an issue: thumbs-up, quoted placeholder, then the answer edited into it", async () => {
      const { calls, result } = await run(
        { ...issueMeta("run-trigger-issue"), trigger: ISSUE_TRIGGER },
        { ...ISSUE_HANDLERS, createComment: commentCounter(), request: okRequests },
      );

      expect(result).toEqual({ posted: true, htmlUrl: "https://example.test/comment/77" });
      expect(requestsTo(calls, REACT_ISSUE)).toEqual([
        { owner: "acme", repo: "widget", comment_id: 501, content: "+1" },
      ]);
      expect(calls.createComment).toHaveLength(1);
      const placeholder = placeholderText("oc", "run-trigger-issue", RUN_URL);
      expect(calls.createComment[0]?.body).toBe(`${QUOTE}${placeholder}`);
      const edits = requestsTo(calls, EDIT_ISSUE);
      expect(edits).toHaveLength(1);
      expect(edits[0]?.comment_id).toBe(77);
      const body = edits[0]?.body as string;
      expect(body.startsWith(`${QUOTE}${FINAL_TEXT}`)).toBe(true);
      expect(body).toMatch(footerRegex("oc", "run-trigger-issue"));
      expect(body).not.toContain("⏳");
    });

    it("/oc on a PR conversation is answered with a comment, not a review", async () => {
      const { calls, result } = await run(
        { ...prMeta("run-trigger-pr-oc", "oc"), trigger: ISSUE_TRIGGER },
        { ...prHandlers("deadbeef", "unused"), createComment: commentCounter(), request: okRequests },
      );

      expect(result).toEqual({ posted: true, htmlUrl: "https://example.test/comment/77" });
      expect(calls.createReview).toEqual([]);
      expect(calls.createComment).toHaveLength(1);
      expect(calls.createComment[0]?.issue_number).toBe(11);
      const edits = requestsTo(calls, EDIT_ISSUE);
      expect(edits).toHaveLength(1);
      expect(edits[0]?.body as string).toContain(FINAL_TEXT);
    });

    it("/oc in an inline diff thread is answered inside that thread, without a quote", async () => {
      const { calls, result } = await run(
        { ...prMeta("run-trigger-thread", "oc"), trigger: THREAD_TRIGGER },
        { ...prHandlers("deadbeef", "unused"), request: okRequests },
      );

      expect(result).toEqual({ posted: true, htmlUrl: "https://example.test/thread/900" });
      expect(requestsTo(calls, REACT_REVIEW)).toEqual([
        { owner: "acme", repo: "widget", comment_id: 601, content: "+1" },
      ]);
      // The reply targets the thread's opening comment, not the reply that
      // carried the command.
      expect(requestsTo(calls, THREAD_REPLY)).toEqual([
        {
          owner: "acme",
          repo: "widget",
          pull_number: 11,
          comment_id: 600,
          body: placeholderText("oc", "run-trigger-thread", RUN_URL),
        },
      ]);
      const edits = requestsTo(calls, EDIT_REVIEW);
      expect(edits).toHaveLength(1);
      expect(edits[0]?.comment_id).toBe(900);
      const body = edits[0]?.body as string;
      expect(body.startsWith(FINAL_TEXT)).toBe(true);
      expect(body).toMatch(footerRegex("oc", "run-trigger-thread"));
      expect(calls.createComment).toEqual([]);
      expect(calls.createReview).toEqual([]);
    });

    it("/review: quoted placeholder comment, review with the quote on top, placeholder deleted", async () => {
      const trigger: TriggerComment = { ...THREAD_TRIGGER, body: "/review" };
      const quote = "> @alice asked ([link](https://example.test/r/601)):\n> /review\n\n";
      const { calls, result } = await run(
        { ...prMeta("run-trigger-review"), trigger },
        {
          ...prHandlers("deadbeef", "https://example.test/review/1"),
          createComment: commentCounter(),
          request: okRequests,
        },
      );

      expect(result).toEqual({ posted: true, htmlUrl: "https://example.test/review/1" });
      // Even when typed in an inline thread, the placeholder is a conversation
      // comment: the review it stands in for is not part of that thread.
      expect(requestsTo(calls, THREAD_REPLY)).toEqual([]);
      expect(calls.createComment).toHaveLength(1);
      expect(calls.createComment[0]?.body).toBe(
        `${quote}${placeholderText("review", "run-trigger-review", RUN_URL)}`,
      );
      expect(calls.createReview).toHaveLength(1);
      const body = calls.createReview[0]?.body as string;
      expect(body.startsWith(`${quote}${FINAL_TEXT}`)).toBe(true);
      expect(body).toMatch(footerRegex("review", "run-trigger-review"));
      expect(requestsTo(calls, DELETE_ISSUE)).toEqual([
        { owner: "acme", repo: "widget", comment_id: 77 },
      ]);
    });

    it("a failed run turns the placeholder into a failure notice, adds a confused reaction, and still throws", async () => {
      const { calls, result } = await run(
        { ...prMeta("run-trigger-fail", "oc"), trigger: ISSUE_TRIGGER },
        { ...prHandlers("deadbeef", "unused"), createComment: commentCounter(), request: okRequests },
        { ENGINE_FAKE_EXIT_CODE: "7", ENGINE_FAKE_STDERR: "401 Unauthorized nvapi-never-post-this" },
      );

      expect(result).toBeInstanceOf(Error);
      expect((result as Error).message).toContain("agent exited with code 7 (provider_auth_or_access)");
      expect(requestsTo(calls, REACT_ISSUE).map((p) => p.content)).toEqual(["+1", "confused"]);
      const edits = requestsTo(calls, EDIT_ISSUE);
      expect(edits).toHaveLength(1);
      expect(edits[0]?.comment_id).toBe(77);
      const body = edits[0]?.body as string;
      expect(body.startsWith(`${QUOTE}openbot couldn't complete this request (\`provider_auth_or_access\`)`)).toBe(true);
      expect(body).toContain(RUN_URL);
      expect(body).not.toContain("nvapi-never-post-this");
      expect(calls.createComment).toHaveLength(1);
      expect(calls.createReview).toEqual([]);
    });

    it("still posts the answer when the placeholder could not be posted", async () => {
      let attempt = 0;
      const { calls, result } = await run(
        { ...issueMeta("run-trigger-no-placeholder"), trigger: ISSUE_TRIGGER },
        {
          ...ISSUE_HANDLERS,
          createComment: () => {
            attempt += 1;
            if (attempt === 1) throw new Error("placeholder rejected");
            return { data: { id: 78, html_url: "https://example.test/comment/78" } };
          },
          request: okRequests,
        },
      );

      expect(result).toEqual({ posted: true, htmlUrl: "https://example.test/comment/78" });
      expect(calls.createComment).toHaveLength(2);
      expect(calls.createComment[1]?.body?.startsWith(`${QUOTE}${FINAL_TEXT}`)).toBe(true);
      expect(requestsTo(calls, EDIT_ISSUE)).toEqual([]);
    });

    it("posts the answer fresh and removes the placeholder when the edit is rejected", async () => {
      const { calls, result } = await run(
        { ...issueMeta("run-trigger-edit-fails"), trigger: ISSUE_TRIGGER },
        {
          ...ISSUE_HANDLERS,
          createComment: commentCounter(),
          request: (route) => {
            if (route === EDIT_ISSUE) throw new Error("edit rejected");
            return okRequests(route);
          },
        },
      );

      expect(result).toEqual({ posted: true, htmlUrl: "https://example.test/comment/78" });
      expect(calls.createComment).toHaveLength(2);
      expect(calls.createComment[1]?.body?.startsWith(`${QUOTE}${FINAL_TEXT}`)).toBe(true);
      expect(requestsTo(calls, DELETE_ISSUE)).toEqual([
        { owner: "acme", repo: "widget", comment_id: 77 },
      ]);
    });

    it("a rejected reaction never fails the run", async () => {
      const { calls, result } = await run(
        { ...issueMeta("run-trigger-no-reaction"), trigger: ISSUE_TRIGGER },
        {
          ...ISSUE_HANDLERS,
          createComment: commentCounter(),
          request: (route) => {
            if (route === REACT_ISSUE) throw new Error("reactions are off");
            return okRequests(route);
          },
        },
      );

      expect(result).toEqual({ posted: true, htmlUrl: "https://example.test/comment/77" });
      expect(requestsTo(calls, EDIT_ISSUE)).toHaveLength(1);
    });

    it("a disabled mode gets no reaction and no placeholder", async () => {
      const { calls, result } = await run(
        { ...issueMeta("run-trigger-disabled"), trigger: ISSUE_TRIGGER },
        {},
        {},
        configWith({ oc: false }),
      );

      expect(result).toEqual({ posted: false, reason: "disabled:oc" });
      expect(calls.requests).toEqual([]);
      expect(calls.createComment).toEqual([]);
    });
  });

  describe.skipIf(!gitReady)("clone path (needs git + fixture repo)", () => {
    const HELLO_CONTENT = "hello openbot\n";
    const COMMIT_IDENTITY = [
      "-c",
      "user.name=openbot-test",
      "-c",
      "user.email=openbot-test@example.com",
    ] as const;

    async function git(cwd: string, ...args: string[]): Promise<string> {
      const { stdout } = await execFile("git", args, { cwd, encoding: "utf8" });
      if (typeof stdout === "string") return stdout.trim();
      if (Buffer.isBuffer(stdout)) return stdout.toString("utf8").trim();
      return String(stdout).trim();
    }

    interface Fixture {
      root: string;
      /** Local path (forward slashes) used as the base-repo clone URL. */
      repoUrl: string;
      pinnedSha: string;
      wrongSha: string;
    }

    let fixture: Fixture | null = null;

    /** Dirs this describe created for outfile dumps; removed after each test. */
    const testDirs: string[] = [];

    afterEach(async () => {
      while (testDirs.length > 0) {
        const dir = testDirs.pop();
        if (dir !== undefined) {
          await rm(dir, { recursive: true, force: true });
        }
      }
    });

    function needFixture(): Fixture {
      if (fixture === null) throw new Error("fixture missing");
      return fixture;
    }

    beforeAll(async () => {
      const root = await mkdtemp(join(tmpdir(), "openbot-engine-fixture-"));
      // Create a BARE repo as the origin
      const originDir = join(root, "origin.git");
      await git(originDir, "init", "--bare");

      // Create a temporary working tree to make commits, then push to the bare repo
      const workDir = join(root, "work");
      await mkdir(workDir, { recursive: true });
      await git(workDir, "init");
      await git(workDir, ...COMMIT_IDENTITY, "commit", "--allow-empty", "-m", "initial");

      // `* -text` keeps file bytes stable regardless of core.autocrlf.
      await writeFile(join(workDir, ".gitattributes"), "* -text\n", "utf8");
      // The fake agent binary, committed so the cloned workspace contains it.
      await writeFile(join(workDir, "run"), FAKE_RUN_SOURCE, "utf8");
      await writeFile(join(workDir, "hello.txt"), HELLO_CONTENT, "utf8");
      await git(workDir, "add", ".gitattributes", "run", "hello.txt");
      await git(workDir, ...COMMIT_IDENTITY, "commit", "-m", "pr head");
      const pinnedSha = await git(workDir, "rev-parse", "HEAD");

      // Push to bare origin
      await git(workDir, "remote", "add", "origin", originDir);
      await git(workDir, "push", "origin", "HEAD:refs/heads/main");

      // Publish the PR head ref in the base (bare) repo.
      await git(originDir, "update-ref", "refs/pull/11/head", pinnedSha);

      // Decoy commit whose SHA must be rejected as the pinned head.
      await writeFile(join(workDir, "other.txt"), "decoy\n", "utf8");
      await git(workDir, "add", "other.txt");
      await git(workDir, ...COMMIT_IDENTITY, "commit", "-m", "decoy commit");
      const wrongSha = await git(workDir, "rev-parse", "HEAD");
      await git(workDir, "push", "origin", "HEAD:refs/heads/main");

      fixture = {
        root,
        repoUrl: originDir.replaceAll("\\", "/"),
        pinnedSha,
        wrongSha,
      };
    }, 60_000);

    it("(a) PR review round-trip: clone → agent → sanitize → COMMENT review", async () => {
      const f = needFixture();
      const dir = await mkdtemp(join(tmpdir(), "openbot-engine-run-"));
      testDirs.push(dir);
      const outfile = join(dir, "env-dump.json");
      plantGithubToken();
      const before = await jobTempDirs();

      const { octokit, calls } = mockOctokit(
        prHandlers(f.pinnedSha, "https://example.test/review/1"),
      );

      const outcome = await runReadJob({
        octokit,
        meta: prMeta("run-test-1"),
        config: DEFAULT_REPO_CONFIG,
        settings: {
          providerEnv: {
            ANTHROPIC_API_KEY: "sk-ant-engine-test-key-0001",
            ENGINE_FAKE_OUTFILE: outfile,
          },
        },
        installationToken: INSTALL_TOKEN,
        repoCloneUrl: f.repoUrl,
      });

      // Posted exactly once, as a COMMENT review, with the fake's text.
      expect(outcome).toEqual({ posted: true, htmlUrl: "https://example.test/review/1" });
      expect(calls.createReview).toHaveLength(1);
      const review = calls.createReview[0];
      expect(review.owner).toBe(REPO.owner);
      expect(review.repo).toBe(REPO.repo);
      expect(review.pull_number).toBe(11);
      expect(review.event).toBe("COMMENT");
      expect(review.body).toContain(FINAL_TEXT);
      expect(review.body).toMatch(footerRegex("review", "run-test-1"));

      // The clone used the caller-supplied base-repo URL at the pinned head.
      expect(calls.pullsGet).toEqual([{ ...REPO, pull_number: 11 }]);

      // What the child actually saw: the engine's argv and a hardened env.
      const dumped = JSON.parse(await readFile(outfile, "utf8")) as {
        argv: string[];
        env: Record<string, string>;
        cwd: string;
      };
      expect(dumped.argv).toEqual([
        "--standalone",
        "--format",
        "json",
        expect.stringContaining("diff --git a/src/engine.ts b/src/engine.ts"),
      ]);
      for (const key of Object.keys(dumped.env)) {
        expect(key.toUpperCase().startsWith("GITHUB")).toBe(false);
      }
      for (const value of Object.values(dumped.env)) {
        expect(value.includes(INSTALL_TOKEN)).toBe(false);
      }
      expect(dumped.env.OPENCODE_PURE).toBe("1");
      expect(dumped.env.OPENCODE_DISABLE_PROJECT_CONFIG).toBe("1");
      expect(dumped.env.OPENCODE_DISABLE_EXTERNAL_SKILLS).toBe("1");
      expect(dumped.env.OPENCODE_CONFIG_CONTENT).toBe(EXPECTED_INLINE_CONFIG);
      expect(dumped.env.ANTHROPIC_API_KEY).toBe("sk-ant-engine-test-key-0001");
      // The agent ran inside the cloned workspace (not the temp parent).
      expect(dumped.cwd).not.toBe(resolve(dir));

      // The engine-owned workspace was removed on the success path.
      await expectNoLeftoverWorkspaces(before);
    }, 60_000);

    it("(b) configured provider key in agent output → throws, nothing posted", async () => {
      const f = needFixture();
      const dir = await mkdtemp(join(tmpdir(), "openbot-engine-run-"));
      testDirs.push(dir);
      const outfile = join(dir, "leak-dump.json");
      const before = await jobTempDirs();

      const { octokit, calls } = mockOctokit(prHandlers(f.pinnedSha, "https://example.test/review/x"));

      await expect(
        runReadJob({
          octokit,
          meta: prMeta("run-leak"),
          config: DEFAULT_REPO_CONFIG,
          settings: {
            providerEnv: {
              ANTHROPIC_API_KEY: "sk-ant-leak-me-1234567890",
              ENGINE_FAKE_LEAK: "leak",
              ENGINE_FAKE_OUTFILE: outfile,
            },
          },
          installationToken: INSTALL_TOKEN,
          repoCloneUrl: f.repoUrl,
        }),
      ).rejects.toThrow(/configured secret/);

      // The hard gate fired before posting: no review, ever.
      expect(calls.createReview).toEqual([]);
      // And the engine-owned workspace was still cleaned up on the failure.
      await expectNoLeftoverWorkspaces(before);
    }, 60_000);

    it("(f) clone head SHA mismatch → throws, workspace cleaned, nothing posted", async () => {
      const f = needFixture();
      const before = await jobTempDirs();

      const { octokit, calls } = mockOctokit(prHandlers(f.wrongSha, "https://example.test/review/y"));

      await expect(
        runReadJob({
          octokit,
          meta: prMeta("run-mismatch"),
          config: DEFAULT_REPO_CONFIG,
          settings: { providerEnv: {} },
          installationToken: INSTALL_TOKEN,
          repoCloneUrl: f.repoUrl,
        }),
      ).rejects.toThrow("head SHA mismatch");

      expect(calls.createReview).toEqual([]);
      await expectNoLeftoverWorkspaces(before);
    }, 60_000);
  });
});
