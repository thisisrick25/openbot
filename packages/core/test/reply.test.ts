import { describe, expect, it, vi } from "vitest";

import {
  addReaction,
  deleteReply,
  editReply,
  PLACEHOLDER_PHRASES,
  placeholderText,
  postReply,
  quoteOf,
  type ReplyContext,
} from "../src/poster/reply.js";
import type { OctokitLike, TriggerComment } from "../src/types.js";

const COMMENT_URL = "https://github.com/acme/widgets/pull/7#issuecomment-42";
const THREAD_URL = "https://github.com/acme/widgets/pull/7#discussion_r43";

const ISSUE_TRIGGER: TriggerComment = {
  id: 42,
  kind: "issue",
  htmlUrl: COMMENT_URL,
  body: "/oc why does the tag step need force?",
};

const THREAD_TRIGGER: TriggerComment = {
  id: 43,
  kind: "review",
  htmlUrl: THREAD_URL,
  body: "/oc is this loop bounded?",
};

function ctx(trigger?: TriggerComment): ReplyContext {
  return { owner: "acme", repo: "widgets", number: 7, triggerUser: "alice", trigger };
}

const QUOTE =
  `> @alice asked ([link](${COMMENT_URL})):\n> /oc why does the tag step need force?\n\n`;

type Request = (route: string, params?: Record<string, unknown>) => Promise<{ data: unknown }>;
type CreateComment = (params: {
  owner: string;
  repo: string;
  issue_number: number;
  body: string;
}) => Promise<{ data: { id?: number; html_url?: string } }>;

/** Structural mock with only the two endpoints the reply module may call. */
function mockOctokit(
  opts: {
    request?: Request;
    createComment?: CreateComment;
  } = {},
) {
  const request = vi.fn<Request>(opts.request ?? (async () => ({ data: {} })));
  const createComment = vi.fn<CreateComment>(
    opts.createComment ?? (async () => ({ data: { id: 900, html_url: "https://gh/c/900" } })),
  );
  const octokit = { request, issues: { createComment } } as unknown as OctokitLike;
  return { octokit, request, createComment };
}

describe("quoteOf", () => {
  it("quotes the command with the author and a link to the comment", () => {
    expect(quoteOf(ctx(ISSUE_TRIGGER))).toBe(QUOTE);
  });

  it("is empty when there is no trigger comment", () => {
    expect(quoteOf(ctx())).toBe("");
  });

  it("collapses a multi-line command onto one quoted line", () => {
    const quote = quoteOf(ctx({ ...ISSUE_TRIGGER, body: "  /oc explain\n\n  this\tfunction \r\n" }));
    expect(quote).toBe(`> @alice asked ([link](${COMMENT_URL})):\n> /oc explain this function\n\n`);
  });

  it("cuts a long command short", () => {
    const quote = quoteOf(ctx({ ...ISSUE_TRIGGER, body: `/oc ${"x".repeat(500)}` }));
    const quoted = quote.split("\n")[1] ?? "";
    expect(quoted).toBe(`> /oc ${"x".repeat(276)}…`);
  });

  it("leaves the link out when the comment URL is unknown", () => {
    const quote = quoteOf(ctx({ ...ISSUE_TRIGGER, htmlUrl: "" }));
    expect(quote).toBe("> @alice asked:\n> /oc why does the tag step need force?\n\n");
  });
});

describe("placeholderText", () => {
  /** Run ids shaped like the real ones: distinct, with no pattern to lean on. */
  const runIds = Array.from({ length: 200 }, (_, i) => `run-${i}-${(i * 2654435761) % 9973}`);

  /** The phrase inside "⏳ <phrase>…", or undefined if the line has another shape. */
  function phraseIn(line: string): string | undefined {
    return /^⏳ (.+)…$/.exec(line)?.[1];
  }

  it("has 10 to 20 distinct phrases per command, with none shared between commands", () => {
    for (const phrases of [PLACEHOLDER_PHRASES.oc, PLACEHOLDER_PHRASES.review]) {
      expect(phrases.length).toBeGreaterThanOrEqual(10);
      expect(phrases.length).toBeLessThanOrEqual(20);
      expect(new Set(phrases).size).toBe(phrases.length);
    }
    for (const phrase of PLACEHOLDER_PHRASES.oc) {
      expect(PLACEHOLDER_PHRASES.review).not.toContain(phrase);
    }
  });

  it("always shows a phrase from the command's own list", () => {
    for (const runId of runIds) {
      expect(PLACEHOLDER_PHRASES.oc).toContain(phraseIn(placeholderText("oc", runId)));
      expect(PLACEHOLDER_PHRASES.review).toContain(phraseIn(placeholderText("review", runId)));
    }
  });

  it("shows the same phrase every time for the same run", () => {
    expect(placeholderText("oc", "run-a")).toBe(placeholderText("oc", "run-a"));
    expect(placeholderText("review", "run-a")).toBe(placeholderText("review", "run-a"));
  });

  it("varies the phrase between runs, reaching every phrase in the list", () => {
    const seenOc = new Set(runIds.map((id) => phraseIn(placeholderText("oc", id))));
    const seenReview = new Set(runIds.map((id) => phraseIn(placeholderText("review", id))));
    expect([...seenOc].sort()).toEqual([...PLACEHOLDER_PHRASES.oc].sort());
    expect([...seenReview].sort()).toEqual([...PLACEHOLDER_PHRASES.review].sort());
  });

  it("links the run after the phrase", () => {
    const bare = placeholderText("oc", "run-a");
    expect(placeholderText("oc", "run-a", "https://gh/run/1")).toBe(
      `${bare} ([view run](https://gh/run/1))`,
    );
  });

  it("has no link when there is no run URL", () => {
    expect(placeholderText("review", "run-a", "")).toBe(placeholderText("review", "run-a"));
    expect(placeholderText("review", "run-a")).not.toContain("view run");
  });
});

describe("addReaction", () => {
  it("reacts to a conversation comment through the issue-comment endpoint", async () => {
    const { octokit, request } = mockOctokit();
    await addReaction(octokit, ctx(ISSUE_TRIGGER), "+1");
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith(
      "POST /repos/{owner}/{repo}/issues/comments/{comment_id}/reactions",
      { owner: "acme", repo: "widgets", comment_id: 42, content: "+1" },
    );
  });

  it("reacts to an inline diff comment through the review-comment endpoint", async () => {
    const { octokit, request } = mockOctokit();
    await addReaction(octokit, ctx(THREAD_TRIGGER), "confused");
    expect(request).toHaveBeenCalledWith(
      "POST /repos/{owner}/{repo}/pulls/comments/{comment_id}/reactions",
      { owner: "acme", repo: "widgets", comment_id: 43, content: "confused" },
    );
  });

  it("never throws when GitHub rejects the reaction", async () => {
    const { octokit } = mockOctokit({
      request: async () => {
        throw new Error("403 Resource not accessible by integration");
      },
    });
    await expect(addReaction(octokit, ctx(ISSUE_TRIGGER), "+1")).resolves.toBeUndefined();
  });

  it("does nothing without a trigger comment", async () => {
    const { octokit, request } = mockOctokit();
    await addReaction(octokit, ctx(), "+1");
    expect(request).not.toHaveBeenCalled();
  });
});

describe("postReply", () => {
  it("answers a conversation comment with a quoted comment", async () => {
    const { octokit, createComment, request } = mockOctokit();
    const reply = await postReply(octokit, ctx(ISSUE_TRIGGER), "The answer.");
    expect(createComment).toHaveBeenCalledWith({
      owner: "acme",
      repo: "widgets",
      issue_number: 7,
      body: `${QUOTE}The answer.`,
    });
    expect(request).not.toHaveBeenCalled();
    expect(reply).toEqual({ id: 900, kind: "comment", htmlUrl: "https://gh/c/900" });
  });

  it("posts a plain comment when there is no trigger comment", async () => {
    const { octokit, createComment } = mockOctokit();
    const reply = await postReply(octokit, ctx(), "The answer.");
    expect(createComment.mock.calls[0]?.[0].body).toBe("The answer.");
    expect(reply.kind).toBe("comment");
  });

  it("answers an inline diff comment inside its thread, without a quote", async () => {
    const { octokit, createComment, request } = mockOctokit({
      request: async () => ({ data: { id: 77, html_url: "https://gh/r/77" } }),
    });
    const reply = await postReply(octokit, ctx(THREAD_TRIGGER), "The answer.");
    expect(request).toHaveBeenCalledWith(
      "POST /repos/{owner}/{repo}/pulls/{pull_number}/comments/{comment_id}/replies",
      { owner: "acme", repo: "widgets", pull_number: 7, comment_id: 43, body: "The answer." },
    );
    expect(createComment).not.toHaveBeenCalled();
    expect(reply).toEqual({ id: 77, kind: "thread", htmlUrl: "https://gh/r/77" });
  });

  it("replies to the top of the thread when the command was itself a reply", async () => {
    const { octokit, request } = mockOctokit({
      request: async () => ({ data: { id: 78, html_url: "https://gh/r/78" } }),
    });
    await postReply(octokit, ctx({ ...THREAD_TRIGGER, threadId: 40 }), "The answer.");
    expect(request.mock.calls[0]?.[1]).toMatchObject({ comment_id: 40 });
  });

  it("falls back to a quoted comment when the thread reply is rejected", async () => {
    const { octokit, createComment } = mockOctokit({
      request: async () => {
        throw new Error("404 Not Found");
      },
    });
    const reply = await postReply(octokit, ctx(THREAD_TRIGGER), "The answer.");
    expect(createComment).toHaveBeenCalledTimes(1);
    expect(createComment.mock.calls[0]?.[0].body).toBe(
      `> @alice asked ([link](${THREAD_URL})):\n> /oc is this loop bounded?\n\nThe answer.`,
    );
    expect(reply.kind).toBe("comment");
  });

  it("can be told to post a comment even for an inline diff trigger", async () => {
    const { octokit, createComment, request } = mockOctokit();
    const reply = await postReply(octokit, ctx(THREAD_TRIGGER), "Working.", { inThread: false });
    expect(request).not.toHaveBeenCalled();
    expect(createComment).toHaveBeenCalledTimes(1);
    expect(reply.kind).toBe("comment");
  });

  it("reports id 0 and an empty URL when the response carries neither", async () => {
    const { octokit } = mockOctokit({ createComment: async () => ({ data: {} }) });
    expect(await postReply(octokit, ctx(ISSUE_TRIGGER), "x")).toEqual({
      id: 0,
      kind: "comment",
      htmlUrl: "",
    });
  });

  it("lets a failed comment post propagate", async () => {
    const { octokit } = mockOctokit({
      createComment: async () => {
        throw new Error("500");
      },
    });
    await expect(postReply(octokit, ctx(ISSUE_TRIGGER), "x")).rejects.toThrow("500");
  });
});

describe("editReply", () => {
  it("rewrites a quoted comment, keeping the quote", async () => {
    const { octokit, request } = mockOctokit();
    await editReply(
      octokit,
      ctx(ISSUE_TRIGGER),
      { id: 900, kind: "comment", htmlUrl: "" },
      "Final answer.",
    );
    expect(request).toHaveBeenCalledWith(
      "PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}",
      { owner: "acme", repo: "widgets", comment_id: 900, body: `${QUOTE}Final answer.` },
    );
  });

  it("rewrites a thread reply without a quote", async () => {
    const { octokit, request } = mockOctokit();
    await editReply(
      octokit,
      ctx(THREAD_TRIGGER),
      { id: 77, kind: "thread", htmlUrl: "" },
      "Final answer.",
    );
    expect(request).toHaveBeenCalledWith(
      "PATCH /repos/{owner}/{repo}/pulls/comments/{comment_id}",
      { owner: "acme", repo: "widgets", comment_id: 77, body: "Final answer." },
    );
  });
});

describe("deleteReply", () => {
  it("deletes a comment", async () => {
    const { octokit, request } = mockOctokit();
    await deleteReply(octokit, ctx(ISSUE_TRIGGER), { id: 900, kind: "comment", htmlUrl: "" });
    expect(request).toHaveBeenCalledWith(
      "DELETE /repos/{owner}/{repo}/issues/comments/{comment_id}",
      { owner: "acme", repo: "widgets", comment_id: 900 },
    );
  });

  it("deletes a thread reply", async () => {
    const { octokit, request } = mockOctokit();
    await deleteReply(octokit, ctx(THREAD_TRIGGER), { id: 77, kind: "thread", htmlUrl: "" });
    expect(request).toHaveBeenCalledWith(
      "DELETE /repos/{owner}/{repo}/pulls/comments/{comment_id}",
      { owner: "acme", repo: "widgets", comment_id: 77 },
    );
  });
});
