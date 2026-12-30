import { describe, expect, it } from "vitest";

import { parseEventPayload } from "../src/event.js";

function issueCommentEvent(onPr: boolean): unknown {
  return {
    event: "issue_comment.created",
    action: "created",
    issue: {
      number: 7,
      ...(onPr ? { pull_request: { url: "https://api.github.com/repos/o/r/pulls/7" } } : {}),
    },
    comment: { id: 42, body: "/review", user: { login: "alice" } },
    repository: {
      full_name: "acme/widget",
      default_branch: "trunk",
      clone_url: "https://github.com/acme/widget.git",
    },
  };
}

function reviewCommentEvent(): unknown {
  return {
    event: "pull_request_review_comment.created",
    action: "created",
    pull_request: { number: 11 },
    comment: { id: 43, body: "/oc fix the loop", user: { login: "bob" } },
    repository: {
      full_name: "acme/widget",
      default_branch: "main",
      clone_url: "https://github.com/acme/widget.git",
    },
  };
}

describe("parseEventPayload", () => {
  it("parses an issue_comment on a plain issue (isPr false, kind issue)", () => {
    const ev = parseEventPayload(issueCommentEvent(false));
    expect(ev).not.toBeNull();
    expect(ev!.owner).toBe("acme");
    expect(ev!.repo).toBe("widget");
    expect(ev!.isPr).toBe(false);
    expect(ev!.kind).toBe("issue");
    expect(ev!.number).toBe(7);
    expect(ev!.commentBody).toBe("/review");
    expect(ev!.triggerUser).toBe("alice");
    expect(ev!.commentId).toBe(42);
    expect(ev!.defaultBranch).toBe("trunk");
    expect(ev!.cloneUrl).toBe("https://github.com/acme/widget.git");
  });

  it("parses an issue_comment on a PR conversation (isPr true)", () => {
    const ev = parseEventPayload(issueCommentEvent(true));
    expect(ev!.isPr).toBe(true);
    expect(ev!.kind).toBe("pr");
  });

  it("parses a pull_request_review_comment (always a PR)", () => {
    const ev = parseEventPayload(reviewCommentEvent());
    expect(ev!.isPr).toBe(true);
    expect(ev!.kind).toBe("pr");
    expect(ev!.number).toBe(11);
    expect(ev!.commentBody).toBe("/oc fix the loop");
    expect(ev!.triggerUser).toBe("bob");
  });

  it("describes a conversation comment as the trigger to reply to", () => {
    const payload = issueCommentEvent(true) as { comment: Record<string, unknown> };
    payload.comment.html_url = "https://github.com/acme/widget/pull/7#issuecomment-42";
    const ev = parseEventPayload(payload);
    expect(ev!.trigger).toEqual({
      id: 42,
      kind: "issue",
      htmlUrl: "https://github.com/acme/widget/pull/7#issuecomment-42",
      body: "/review",
    });
  });

  it("describes an inline diff comment as a review trigger", () => {
    const payload = reviewCommentEvent() as { comment: Record<string, unknown> };
    payload.comment.html_url = "https://github.com/acme/widget/pull/11#discussion_r43";
    const ev = parseEventPayload(payload);
    expect(ev!.trigger).toEqual({
      id: 43,
      kind: "review",
      htmlUrl: "https://github.com/acme/widget/pull/11#discussion_r43",
      body: "/oc fix the loop",
    });
  });

  it("records the thread's opening comment when the trigger is itself a reply", () => {
    const payload = reviewCommentEvent() as { comment: Record<string, unknown> };
    payload.comment.in_reply_to_id = 40;
    const ev = parseEventPayload(payload);
    expect(ev!.trigger.threadId).toBe(40);
  });

  it("leaves the link empty when the payload has none", () => {
    const ev = parseEventPayload(issueCommentEvent(false));
    expect(ev!.trigger.htmlUrl).toBe("");
    expect(ev!.trigger.threadId).toBeUndefined();
  });

  it("ignores comments written by a bot", () => {
    const payload = reviewCommentEvent() as { comment: Record<string, unknown> };
    payload.comment.user = { login: "openbot-review[bot]", type: "Bot" };
    expect(parseEventPayload(payload)).toBeNull();
  });

  it("returns null when the comment has no id", () => {
    const payload = issueCommentEvent(true) as { comment: Record<string, unknown> };
    delete payload.comment.id;
    expect(parseEventPayload(payload)).toBeNull();
  });

  it("returns null for unsupported events (push, schedule, closed)", () => {
    expect(parseEventPayload({ event: "push" })).toBeNull();
    expect(parseEventPayload({ event: "issues.closed", issue: {}, comment: {} })).toBeNull();
  });

  it("returns null on malformed payloads (no comment, no repository, no number)", () => {
    expect(parseEventPayload(null)).toBeNull();
    expect(parseEventPayload({ event: "issue_comment.created" })).toBeNull();
    expect(parseEventPayload({ event: "issue_comment.created", comment: {} })).toBeNull();
    expect(
      parseEventPayload({
        event: "issue_comment.created",
        issue: { number: 1 },
        comment: { id: 2, body: "/review" },
      }),
    ).toBeNull(); // repository missing → no owner/repo
    expect(
      parseEventPayload({
        event: "issue_comment.created",
        issue: {},
        comment: { id: 2, body: "/review" },
        repository: { full_name: "acme/widget" },
      }),
    ).toBeNull(); // number missing
  });
});
