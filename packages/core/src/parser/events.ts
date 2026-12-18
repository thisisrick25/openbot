import { makeLogger } from "../log.js";
import type { AgentResult, ToolCall } from "../types.js";

const logger = makeLogger("parser");

/** Longest prefix of a raw line kept in debug logs (streams can be huge). */
const LOG_LINE_LIMIT = 200;

/**
 * Tolerant JSONL parser for `opencode run --standalone --format json` stdout.
 *
 * The CLI writes one JSON object per line with a top-level `type` of
 * `step_start`, `text`, `tool_use`, `step_finish` or `error` (plus
 * version-dependent extras). Lines fold into an {@link AgentResult}:
 *
 * - `finalText` — full text of the LAST assistant message. `text` events are
 *   accumulated per `part.messageID`: delta-style CLI builds stream several
 *   fragments of one message, which are concatenated in arrival order to
 *   rebuild it. The latest message (arrival order) whose complete text is
 *   non-blank wins; blank-only messages carry no content and never clobber
 *   an earlier text. `text` events without a message id (no known CLI build
 *   emits them) each stand alone as their own message.
 * - `toolCalls` — every `tool_use` event in stream order. `denied` is true
 *   when the invocation was rejected: `opencode run` auto-rejects permission
 *   prompts, and the rejected call comes back as a tool part with
 *   `part.state.status === "error"` (rejection text in `part.state.error`).
 * - `usage` — `inputTokens`/`outputTokens` summed over every `step_finish`
 *   token block; present only when at least one block carried numbers.
 *   Reasoning and cache tokens are reported separately by the CLI and are
 *   deliberately not folded into these two fields.
 * - `sessionId` — the last non-empty top-level `sessionID` seen on any line.
 * - `exitCode` — passed through verbatim.
 *
 * Never throws: blank lines are skipped; lines that fail to parse (or decode
 * to something other than an object) are skipped with a debug log; unknown
 * event types are ignored silently. CLI versions differ in what they emit
 * (e.g. newer builds add `reasoning`), and the hand-written fixtures here are
 * replaced by a recorded real stream in Task 17 — tolerance is the point.
 */
export function parseEventStream(stdout: string, exitCode: number): AgentResult {
  const toolCalls: ToolCall[] = [];
  let sessionId: string | undefined;
  let sawTokens = false;
  let inputTokens = 0;
  let outputTokens = 0;

  // Assistant message text, accumulated per message id. Map iteration order
  // is insertion order, i.e. the order messages first appeared in the stream.
  const messageText = new Map<string, string>();
  let anonymousTextEvents = 0;

  for (const rawLine of stdout.split("\n")) {
    // Trim handles CRLF endings, indentation and stray whitespace alike.
    const line = rawLine.trim();
    if (line === "") continue;

    let value: unknown;
    try {
      value = JSON.parse(line) as unknown;
    } catch {
      logger.debug({ line: clipForLog(line) }, "skipping unparseable event-stream line");
      continue;
    }
    if (!isRecord(value)) {
      logger.debug({ line: clipForLog(line) }, "skipping non-object event-stream line");
      continue;
    }

    switch (value.type) {
      case "text": {
        const part = asRecord(value.part);
        const text = part === undefined ? undefined : asString(part.text);
        if (text === undefined) break; // missing or non-string text: nothing to accumulate
        const messageID = asString(part?.messageID);
        // Delta fragments of one message share its id and concatenate in
        // arrival order; id-less events (defensive fallback) each stand
        // alone, preserving last-non-blank-event semantics for such streams.
        const key =
          messageID !== undefined && messageID !== ""
            ? messageID
            : `#anonymous-${(anonymousTextEvents += 1)}`;
        messageText.set(key, (messageText.get(key) ?? "") + text);
        break;
      }
      case "tool_use": {
        const part = asRecord(value.part);
        const tool = part === undefined ? undefined : asString(part.tool);
        if (tool === undefined || tool === "") break; // nameless invocation: nothing to record
        const state = asRecord(part?.state);
        toolCalls.push({ tool, denied: state?.status === "error" });
        break;
      }
      case "step_finish": {
        const part = asRecord(value.part);
        const tokens = asRecord(part?.tokens);
        const input = tokens === undefined ? undefined : asFiniteNumber(tokens.input);
        const output = tokens === undefined ? undefined : asFiniteNumber(tokens.output);
        if (input === undefined && output === undefined) break;
        sawTokens = true;
        inputTokens += input ?? 0;
        outputTokens += output ?? 0;
        break;
      }
      default:
        // Unknown or uninteresting type (`error`, `reasoning`, …): ignored.
        break;
    }

    // Every documented event carries the session id at top level.
    const sid = asString(value.sessionID);
    if (sid !== undefined && sid !== "") sessionId = sid;
  }

  // finalText = the full text of the LAST assistant message: the latest
  // message in arrival order whose accumulated text is non-blank.
  let finalText = "";
  for (const text of messageText.values()) {
    if (text.trim() !== "") finalText = text;
  }

  const result: AgentResult = { finalText, toolCalls, exitCode };
  if (sawTokens) result.usage = { inputTokens, outputTokens };
  if (sessionId !== undefined) result.sessionId = sessionId;
  return result;
}

/** Narrow to a plain object (null and arrays are not objects here). */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Keep debug logs bounded: a malformed line can be an entire giant message. */
function clipForLog(line: string): string {
  return line.length > LOG_LINE_LIMIT ? `${line.slice(0, LOG_LINE_LIMIT)}...` : line;
}
