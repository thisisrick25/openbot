import { describe, expect, it, vi } from "vitest";

import { postIssueComment, postPrReview, withFooter } from "../src/poster/post.js";
import type { OctokitLike, RunMeta } from "../src/types.js";

const REPO = { owner: "acme", repo: "widgets" };
const PR = { ...REPO, number: 7 };
const ISSUE = { ...REPO, number: 12 };

const META: RunMeta = {
  runId: "run-1a2b3c",
  installId: 1,
  owner: "acme",
  repo: "widgets",
  kind: "pr",
  number: 7,
  command: "review",
  triggerUser: "alice",
  model: "test-model",
};

/** META with a `command: "oc"`, `kind: "issue"` flavor for the issue path. */
const OC_META: RunMeta = {
  runId: "run-9f8e7d",
  installId: 1,
  owner: "acme",
  repo: "widgets",
  kind: "issue",
  number: 12,
  command: "oc",
  triggerUser: "bob",
  model: "test-model",
};

/** Shape of the one endpoint the PR poster is allowed to call. */
type CreateReviewEndpoint = (params: {
  owner: string;
  repo: string;
  pull_number: number;
  event: string;
  body: string;
}) => Promise<unknown>;

/** Shape of the one endpoint the issue poster is allowed to call. */
type CreateCommentEndpoint = (params: {
  owner: string;
  repo: string;
  issue_number: number;
  body: string;
}) => Promise<unknown>;

/** Build a structural mock of the tiny Octokit surface the PR poster uses. */
function makeReviewOctokit(endpoint: CreateReviewEndpoint): OctokitLike {
  return { pulls: { createReview: endpoint } } as unknown as OctokitLike;
}

/** Build a structural mock of the tiny Octokit surface the issue poster uses. */
function makeCommentOctokit(endpoint: CreateCommentEndpoint): OctokitLike {
  return { issues: { createComment: endpoint } } as unknown as OctokitLike;
}

describe("withFooter", () => {
  it("appends the footer in the exact contracted format", () => {
    const out = withFooter("Review body.", META, 12_500);
    expect(out).toBe(
      "Review body.\n\n---\n*openbot · review · test-model · 13s · triggered by @alice · run `run-1a2b3c`*",
    );
  });

  it("matches the format regex, with duration in whole seconds", () => {
    // 12_500 ms → 13 whole seconds (rounded).
    const out = withFooter("Review body.", META, 12_500);
    expect(out).toMatch(
      /^Review body\.\n\n---\n\*openbot · review · test-model · \d+s · triggered by @alice · run `run-1a2b3c`\*$/,
    );
    expect(out).toContain("· 13s ·");
  });

  it("expresses whole seconds and clamps negative durations to 0", () => {
    expect(withFooter("", META, 4_000)).toContain("· 4s ·");
    expect(withFooter("", META, 0)).toContain("· 0s ·");
    expect(withFooter("", META, -50)).toContain("· 0s ·");
  });

  it("renders the oc command and oc run metadata", () => {
    const out = withFooter("Done.", OC_META, 65_000);
    expect(out).toBe(
      "Done.\n\n---\n*openbot · oc · test-model · 65s · triggered by @bob · run `run-9f8e7d`*",
    );
  });
});

describe("postPrReview", () => {
  it("creates exactly one review with event COMMENT and the footer'd body, and returns its html_url", async () => {
    const createReview = vi.fn(() =>
      Promise.resolve({
        data: { html_url: "https://github.com/acme/widgets/pull/7#pullrequestreview-42" },
      }),
    );
    const octokit = makeReviewOctokit(createReview);

    const body = withFooter("Found two issues.", META, 12_500);
    await expect(postPrReview(octokit, PR, body)).resolves.toBe(
      "https://github.com/acme/widgets/pull/7#pullrequestreview-42",
    );

    expect(createReview).toHaveBeenCalledTimes(1);
    expect(createReview).toHaveBeenCalledWith({
      owner: "acme",
      repo: "widgets",
      pull_number: 7,
      event: "COMMENT",
      body,
    });
  });

  it("attaches inline comments pinned to the reviewed commit when given", async () => {
    const createReview = vi.fn(() => Promise.resolve({ data: { html_url: "u" } }));
    const octokit = makeReviewOctokit(createReview);
    const comments = [{ path: "a.ts", line: 3, side: "RIGHT" as const, body: "**[WARNING]** x" }];

    await postPrReview(octokit, PR, "body", { commitId: "abc123", comments });

    expect(createReview).toHaveBeenCalledWith({
      owner: "acme",
      repo: "widgets",
      pull_number: 7,
      event: "COMMENT",
      body: "body",
      commit_id: "abc123",
      comments,
    });
  });

  it("returns an empty html_url when the review response has none", async () => {
    const createReview = vi.fn(() => Promise.resolve({ data: {} }));
    const octokit = makeReviewOctokit(createReview);

    await expect(postPrReview(octokit, PR, "body")).resolves.toBe("");
  });

  it("propagates API failures to the caller instead of swallowing them", async () => {
    const octokit = makeReviewOctokit(() => Promise.reject(new Error("boom")));
    await expect(postPrReview(octokit, PR, "body")).rejects.toThrow("boom");
  });
});

describe("postIssueComment", () => {
  it("creates exactly one comment with the given body and returns its html_url", async () => {
    const createComment = vi.fn(() =>
      Promise.resolve({
        data: { html_url: "https://github.com/acme/widgets/issues/12#issuecomment-9" },
      }),
    );
    const octokit = makeCommentOctokit(createComment);

    const body = withFooter("Ran the prompt.", OC_META, 4_200);
    await expect(postIssueComment(octokit, ISSUE, body)).resolves.toBe(
      "https://github.com/acme/widgets/issues/12#issuecomment-9",
    );

    expect(createComment).toHaveBeenCalledTimes(1);
    expect(createComment).toHaveBeenCalledWith({
      owner: "acme",
      repo: "widgets",
      issue_number: 12,
      body,
    });
  });

  it("returns an empty html_url when the comment response has none", async () => {
    const createComment = vi.fn(() => Promise.resolve({ data: {} }));
    const octokit = makeCommentOctokit(createComment);

    await expect(postIssueComment(octokit, ISSUE, "body")).resolves.toBe("");
  });

  it("propagates API failures to the caller instead of swallowing them", async () => {
    const octokit = makeCommentOctokit(() => Promise.reject(new Error("boom")));
    await expect(postIssueComment(octokit, ISSUE, "body")).rejects.toThrow("boom");
  });
});
