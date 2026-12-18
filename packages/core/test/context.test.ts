import { describe, expect, it } from "vitest";

import { fetchIssueContext } from "../src/context/issue.js";
import { fetchPrContext } from "../src/context/pr.js";
import { selectFiles } from "../src/context/truncate.js";
import type { OctokitLike } from "../src/types.js";

const REPO = { owner: "acme", repo: "widget" };
const PULL_NUMBER = 7;

/** Params of the raw-diff request (`octokit.request` with the diff media type). */
type DiffRequestParams = {
  owner: string;
  repo: string;
  pull_number: number;
  mediaType?: { format?: string };
};

type PullsGetParams = { owner: string; repo: string; pull_number: number };
type IssuesGetParams = { owner: string; repo: string; issue_number: number };
type ListCommentsParams = { owner: string; repo: string; issue_number: number; per_page?: number };
type ListFilesParams = { owner: string; repo: string; pull_number: number; per_page?: number };

/** Every endpoint the context modules may call, each with recorded params. */
interface MockCalls {
  pullsGet: PullsGetParams[];
  diffRequest: Array<{ route: string; params: DiffRequestParams }>;
  listComments: ListCommentsParams[];
  listFiles: ListFilesParams[];
  issuesGet: IssuesGetParams[];
}

interface MockHandlers {
  pullsGet?: (params: PullsGetParams) => unknown;
  diffRequest?: (route: string, params: DiffRequestParams) => unknown;
  listComments?: (params: ListCommentsParams) => unknown;
  listFiles?: (params: ListFilesParams) => unknown;
  issuesGet?: (params: IssuesGetParams) => unknown;
}

/**
 * Structural mock of the Octokit surface the context modules use (see
 * `OctokitLike`: tests pass structural mocks). Endpoints without a handler
 * throw, so any unexpected call fails the test loudly.
 */
function mockOctokit(handlers: MockHandlers = {}): { octokit: OctokitLike; calls: MockCalls } {
  const calls: MockCalls = {
    pullsGet: [],
    diffRequest: [],
    listComments: [],
    listFiles: [],
    issuesGet: [],
  };
  const octokit = {
    pulls: {
      get: async (params: PullsGetParams) => {
        calls.pullsGet.push(params);
        if (!handlers.pullsGet) throw new Error("unexpected octokit.pulls.get call");
        return handlers.pullsGet(params);
      },
      listFiles: async (params: ListFilesParams) => {
        calls.listFiles.push(params);
        if (!handlers.listFiles) throw new Error("unexpected octokit.pulls.listFiles call");
        return handlers.listFiles(params);
      },
    },
    issues: {
      get: async (params: IssuesGetParams) => {
        calls.issuesGet.push(params);
        if (!handlers.issuesGet) throw new Error("unexpected octokit.issues.get call");
        return handlers.issuesGet(params);
      },
      listComments: async (params: ListCommentsParams) => {
        calls.listComments.push(params);
        if (!handlers.listComments) throw new Error("unexpected octokit.issues.listComments call");
        return handlers.listComments(params);
      },
    },
    request: async (route: string, params: DiffRequestParams) => {
      calls.diffRequest.push({ route, params });
      if (!handlers.diffRequest) throw new Error("unexpected octokit.request call");
      return handlers.diffRequest(route, params);
    },
  } as unknown as OctokitLike;
  return { octokit, calls };
}

/** `pulls.get` payload for the fixture PR. */
function pullResponse(): unknown {
  return {
    data: {
      number: PULL_NUMBER,
      title: "Add widget flux capacitor",
      body: "Fixes the flux capacitor.",
      user: { login: "alice" },
      head: { sha: "abc123" },
      base: { sha: "def456", ref: "main" },
    },
  };
}

const PR_COMMENTS = [
  { user: { login: "bob" }, body: "Please double-check the retry loop." },
  { user: null, body: null },
];

describe("fetchPrContext", () => {
  it("returns meta, diff and comments when the diff fits the budget", async () => {
    const diff = "diff --git a/src/x.ts b/src/x.ts\n+export const x = 1;\n";
    const { octokit, calls } = mockOctokit({
      pullsGet: () => pullResponse(),
      diffRequest: () => ({ data: diff }),
      listComments: () => ({ data: PR_COMMENTS }),
    });

    const ctx = await fetchPrContext(octokit, { ...REPO, number: PULL_NUMBER, maxDiffBytes: 100000 });

    expect(ctx).toEqual({
      number: PULL_NUMBER,
      title: "Add widget flux capacitor",
      body: "Fixes the flux capacitor.",
      author: "alice",
      headSha: "abc123",
      baseSha: "def456",
      baseRef: "main",
      diff,
      files: [],
      truncated: false,
      comments: [
        { author: "bob", body: "Please double-check the retry loop." },
        { author: "", body: "" }, // missing user/body degrade to empty strings
      ],
    });
    // The raw diff comes through `octokit.request` with the diff media type.
    expect(calls.diffRequest).toEqual([
      {
        route: "GET /repos/{owner}/{repo}/pulls/{pull_number}",
        params: { ...REPO, pull_number: PULL_NUMBER, mediaType: { format: "diff" } },
      },
    ]);
    // No per-file selection is needed within the budget.
    expect(calls.listFiles).toEqual([]);
  });

  it("keeps the full diff when it is exactly max_diff_bytes", async () => {
    const diff = "x".repeat(1000);
    const { octokit, calls } = mockOctokit({
      pullsGet: () => pullResponse(),
      diffRequest: () => ({ data: diff }),
      listComments: () => ({ data: [] }),
    });

    const ctx = await fetchPrContext(octokit, { ...REPO, number: PULL_NUMBER, maxDiffBytes: 1000 });

    expect(ctx.truncated).toBe(false);
    expect(ctx.diff).toBe(diff);
    expect(ctx.files).toEqual([]);
    expect(calls.listFiles).toEqual([]);
  });

  it("truncated flag set when diff exceeds cap", async () => {
    const { octokit, calls } = mockOctokit({
      pullsGet: () => pullResponse(),
      diffRequest: () => ({ data: "x".repeat(1100) }), // 1100 bytes > 1000-byte cap
      listComments: () => ({ data: PR_COMMENTS }),
      listFiles: () => ({
        data: [
          { filename: "big.ts", patch: "p".repeat(600) },
          { filename: "medium.ts", patch: "m".repeat(500) },
          { filename: "small.ts", patch: "s".repeat(100) },
        ],
      }),
    });

    const ctx = await fetchPrContext(octokit, { ...REPO, number: PULL_NUMBER, maxDiffBytes: 1000 });

    expect(ctx.truncated).toBe(true);
    // The full diff is withheld once the cap is exceeded.
    expect(ctx.diff).toBe("");
    // 600 + 500 > 1000, so medium.ts is skipped; 600 + 100 still fits.
    expect(ctx.files).toEqual([
      { filename: "big.ts", patch: "p".repeat(600) },
      { filename: "small.ts", patch: "s".repeat(100) },
    ]);
    // Meta and comments survive truncation.
    expect(ctx.title).toBe("Add widget flux capacitor");
    expect(ctx.comments).toHaveLength(2);
    expect(calls.listFiles).toEqual([{ ...REPO, pull_number: PULL_NUMBER, per_page: 100 }]);
  });
});

describe("selectFiles", () => {
  it("selects largest files within budget", () => {
    const files = [
      { filename: "a.ts", patch: "a".repeat(300) },
      { filename: "b.ts", patch: "b".repeat(250) },
      { filename: "c.ts", patch: "c".repeat(200) },
      { filename: "d.ts", patch: "d".repeat(150) },
      { filename: "e.ts", patch: "e".repeat(100) },
    ];

    // 300 + 250 + 200 = 750 fits exactly; 150 or 100 on top would overflow,
    // so the budget excludes the smallest files.
    const selected = selectFiles(files, 750);

    expect(selected).toEqual([files[0], files[1], files[2]]);
    expect(selected.map((f) => f.filename)).toEqual(["a.ts", "b.ts", "c.ts"]); // largest first
    const totalBytes = selected.reduce((sum, f) => sum + Buffer.byteLength(f.patch, "utf8"), 0);
    expect(totalBytes).toBe(750);
  });

  it("skips a file that alone exceeds the budget but keeps smaller ones", () => {
    const files = [
      { filename: "huge.ts", patch: "h".repeat(500) },
      { filename: "tiny.ts", patch: "t".repeat(100) },
    ];

    expect(selectFiles(files, 300)).toEqual([{ filename: "tiny.ts", patch: "t".repeat(100) }]);
  });

  it("returns nothing for an empty list or a non-positive budget", () => {
    const files = [{ filename: "a.ts", patch: "abc" }];
    expect(selectFiles([], 100)).toEqual([]);
    expect(selectFiles(files, 0)).toEqual([]);
    expect(selectFiles(files, -1)).toEqual([]);
  });
});

describe("fetchIssueContext", () => {
  it("issue path returns body and comments", async () => {
    const { octokit, calls } = mockOctokit({
      issuesGet: () => ({
        data: {
          number: 42,
          title: "Bot posts duplicates",
          body: "Sometimes the same review is posted twice.",
          user: { login: "carol" },
        },
      }),
      listComments: () => ({
        data: [
          { user: { login: "dave" }, body: "Repro: comment twice quickly." },
          { user: { login: "erin" }, body: "Still happens today." },
        ],
      }),
    });

    const ctx = await fetchIssueContext(octokit, { ...REPO, number: 42 });

    expect(ctx).toEqual({
      number: 42,
      title: "Bot posts duplicates",
      body: "Sometimes the same review is posted twice.",
      author: "carol",
      comments: [
        { author: "dave", body: "Repro: comment twice quickly." },
        { author: "erin", body: "Still happens today." },
      ],
    });
    expect(calls.issuesGet).toEqual([{ ...REPO, issue_number: 42 }]);
    expect(calls.listComments).toEqual([{ ...REPO, issue_number: 42, per_page: 100 }]);
    // The issue path never touches the PR endpoints.
    expect(calls.pullsGet).toEqual([]);
    expect(calls.diffRequest).toEqual([]);
  });
});
