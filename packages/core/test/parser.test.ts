import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { parseEventStream } from "../src/parser/events.js";

/** Load a JSONL event fixture (hand-written here; recorded real stream in Task 17). */
function fixture(name: string): string {
  return readFileSync(new URL(`./fixtures/events/${name}.jsonl`, import.meta.url), "utf8");
}

describe("parseEventStream", () => {
  it("happy: finalText is the last assistant message; usage and sessionId populated", () => {
    const result = parseEventStream(fixture("happy"), 0);

    // Two assistant messages were emitted; the second one wins.
    expect(result.finalText).toBe(
      "**Bug:** `attempt < retries` drops the final retry because the counter is 0-based. Change the guard to `attempt + 1 < retries`.",
    );
    expect(result.finalText).not.toContain("checking the guard condition");
    expect(result.toolCalls).toEqual([]);
    // Tokens are summed across the two step_finish events: 21772 + 671, 110 + 8.
    expect(result.usage).toEqual({ inputTokens: 22443, outputTokens: 118 });
    expect(result.sessionId).toBe("ses_494719016ffe85dkDMj0FPRbHK");
    expect(result.exitCode).toBe(0);
  });

  it("denials: rejected bash call recorded as denied, allowed tools as not denied", () => {
    const result = parseEventStream(fixture("denials"), 0);

    // grep completed normally; bash was rejected by the hardened permission
    // config (tool_use with state.status "error").
    expect(result.toolCalls).toEqual([
      { tool: "grep", denied: false },
      { tool: "bash", denied: true },
    ]);
    expect(result.finalText).toContain("Shell commands are not permitted");
  });

  it("malformed: garbage, non-object and unknown lines are skipped; result still built", () => {
    const result = parseEventStream(fixture("malformed"), 1);

    // Only the valid text event becomes finalText — not the truncated text
    // line, the reasoning event, or the plugin noise.
    expect(result.finalText).toBe(
      "Review posted: the retry loop skips its final attempt; the guard should be `attempt + 1 < retries`.",
    );
    expect(result.toolCalls).toEqual([]);
    expect(result.usage).toEqual({ inputTokens: 500, outputTokens: 40 });
    expect(result.sessionId).toBe("ses_c0ffee12ab34cd56ef78ab90");
    expect(result.exitCode).toBe(1);
  });

  it("empty input yields an empty result with the exit code preserved", () => {
    expect(parseEventStream("", 0)).toEqual({ finalText: "", toolCalls: [], exitCode: 0 });
    expect(parseEventStream("\n \n\t\n", 0)).toEqual({ finalText: "", toolCalls: [], exitCode: 0 });
  });

  it("blank text parts and CRLF endings neither clobber finalText nor break parsing", () => {
    const stream = [
      JSON.stringify({ type: "text", part: { type: "text", text: "final answer" } }),
      JSON.stringify({ type: "text", part: { type: "text", text: "" } }),
      JSON.stringify({ type: "text", part: { type: "text", text: "   " } }),
    ].join("\r\n");

    expect(parseEventStream(stream, 0)).toEqual({
      finalText: "final answer",
      toolCalls: [],
      exitCode: 0,
    });
  });

  it("delta-style stream: fragments of one message concatenate in arrival order", () => {
    const stream = [
      JSON.stringify({ type: "text", part: { type: "text", messageID: "msg_a", text: "Read the " } }),
      JSON.stringify({ type: "text", part: { type: "text", messageID: "msg_a", text: "file " } }),
      JSON.stringify({ type: "text", part: { type: "text", messageID: "msg_a", text: "now." } }),
    ].join("\n");

    expect(parseEventStream(stream, 0)).toEqual({
      finalText: "Read the file now.",
      toolCalls: [],
      exitCode: 0,
    });
  });

  it("delta-style stream: the last non-blank message wins in full; earlier messages never leak", () => {
    const stream = [
      { type: "text", part: { type: "text", messageID: "msg_1", text: "First message: " } },
      { type: "text", part: { type: "text", messageID: "msg_1", text: "a partial thought" } },
      { type: "text", part: { type: "text", messageID: "msg_2", text: "**Bug:** the guard " } },
      {
        type: "text",
        part: { type: "text", messageID: "msg_2", text: "should be `attempt + 1 < retries`." },
      },
    ]
      .map((event) => JSON.stringify(event))
      .join("\n");

    const result = parseEventStream(stream, 0);
    expect(result.finalText).toBe("**Bug:** the guard should be `attempt + 1 < retries`.");
    expect(result.finalText).not.toContain("First message");
  });

  it("delta fragments interleaved with other events still rebuild one message", () => {
    const stream = [
      JSON.stringify({ type: "step_start", sessionID: "ses_x", part: { messageID: "msg_1" } }),
      JSON.stringify({ type: "text", part: { type: "text", messageID: "msg_1", text: "half a " } }),
      JSON.stringify({
        type: "tool_use",
        part: { type: "tool", tool: "read", state: { status: "completed" } },
      }),
      JSON.stringify({ type: "text", part: { type: "text", messageID: "msg_1", text: "sentence" } }),
      JSON.stringify({
        type: "step_finish",
        sessionID: "ses_x",
        part: { messageID: "msg_1", tokens: { input: 12, output: 3 } },
      }),
    ].join("\n");

    const result = parseEventStream(stream, 0);
    expect(result.finalText).toBe("half a sentence");
    expect(result.toolCalls).toEqual([{ tool: "read", denied: false }]);
    expect(result.usage).toEqual({ inputTokens: 12, outputTokens: 3 });
  });

  it("a message that only ever emits blank text never becomes finalText", () => {
    const stream = [
      JSON.stringify({ type: "text", part: { type: "text", messageID: "msg_1", text: "real answer" } }),
      JSON.stringify({ type: "text", part: { type: "text", messageID: "msg_2", text: "" } }),
      JSON.stringify({ type: "text", part: { type: "text", messageID: "msg_2", text: "   " } }),
    ].join("\n");

    expect(parseEventStream(stream, 0).finalText).toBe("real answer");
  });

  it("id-less text events each stand alone: the last non-blank one wins", () => {
    const stream = [
      JSON.stringify({ type: "text", part: { type: "text", text: "older text" } }),
      JSON.stringify({ type: "text", part: { type: "text", text: "" } }),
      JSON.stringify({ type: "text", part: { type: "text", text: "newer text" } }),
    ].join("\n");

    expect(parseEventStream(stream, 0).finalText).toBe("newer text");
  });

  it("tolerates partial tool parts: missing state or missing tool name never crash", () => {
    const stream = [
      JSON.stringify({ type: "tool_use", part: { type: "tool", tool: "read", state: {} } }),
      JSON.stringify({ type: "tool_use", part: { type: "tool", state: { status: "completed" } } }),
      JSON.stringify({ type: "tool_use" }),
    ].join("\n");

    expect(parseEventStream(stream, 0).toolCalls).toEqual([{ tool: "read", denied: false }]);
  });
});
