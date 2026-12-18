import { describe, expect, it } from "vitest";

import { parseCommand } from "../src/commands.js";

describe("parseCommand", () => {
  it("parses /review on a pull request", () => {
    expect(parseCommand("/review", true)).toEqual({ kind: "review" });
    expect(parseCommand("/review\n", true)).toEqual({ kind: "review" });
    expect(parseCommand("  /review", true)).toEqual({ kind: "review" });
    expect(parseCommand("/review focus on the types", true)).toEqual({ kind: "review" });
  });

  it("rejects /review on a plain issue with a pointer to /oc", () => {
    const result = parseCommand("/review", false);
    expect(result).toEqual({
      kind: "unsupported",
      reason: expect.stringContaining("/oc <prompt>"),
    });
    if (result?.kind === "unsupported") {
      expect(result.reason).toMatch(/pull request/i);
    }
  });

  it("parses /oc with its prompt on PRs and issues alike", () => {
    expect(parseCommand("/oc fix the bug", true)).toEqual({ kind: "oc", prompt: "fix the bug" });
    expect(parseCommand("/oc fix the bug", false)).toEqual({ kind: "oc", prompt: "fix the bug" });
    expect(parseCommand("  /oc   explain this hunk", true)).toEqual({
      kind: "oc",
      prompt: "explain this hunk",
    });
  });

  it("preserves multiline unicode prompt", () => {
    const body = "/oc 修复这个 bug：\n1. 先复现\n2. 修复\n谢谢";
    expect(parseCommand(body, true)).toEqual({
      kind: "oc",
      prompt: "修复这个 bug：\n1. 先复现\n2. 修复\n谢谢",
    });
  });

  it("rejects bare /oc with usage help", () => {
    expect(parseCommand("/oc", true)).toEqual({
      kind: "unsupported",
      reason: "usage: /oc <prompt>",
    });
    expect(parseCommand("/oc   ", false)).toEqual({
      kind: "unsupported",
      reason: "usage: /oc <prompt>",
    });
  });

  it("ignores comments that are not ours", () => {
    expect(parseCommand("/not-ours", true)).toBeNull();
    expect(parseCommand("just a plain comment", false)).toBeNull();
    expect(parseCommand("", true)).toBeNull();
    // Not at the start of the comment -> not addressed to the bot (anti-loop).
    expect(parseCommand("please /review this", true)).toBeNull();
    // The token must be a whole word: /reviews and /octocat are not commands.
    expect(parseCommand("/reviews", true)).toBeNull();
    expect(parseCommand("/octocat says hi", true)).toBeNull();
  });
});
