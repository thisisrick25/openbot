import type { ParsedCommand } from "./types.js";

const REVIEW_TOKEN = "/review";
const OC_TOKEN = "/oc";

const OC_USAGE = "usage: /oc <prompt>";
const REVIEW_ON_ISSUE_REASON =
  "`/review` only works on pull requests. On an issue, use `/oc <prompt>` instead.";

/**
 * Parse a trigger comment into a bot command.
 *
 * The command token must open the comment (leading whitespace tolerated) and
 * be followed by whitespace or the end of the body — so `/reviews`,
 * `/octocat`, and "please /review this" return `null` and never retrigger the
 * bot. `null` means "not ours, ignore silently"; `{ kind: "unsupported" }`
 * means the comment was addressed to us but the request cannot run here, and
 * the reason is safe to post back as guidance.
 *
 * For `/oc`, everything after the token and its whitespace separator is kept
 * verbatim as the prompt — newlines, unicode, and trailing whitespace intact.
 * `/oc` works on both PRs and issues; `/review` is PR-only and answers with a
 * pointer to `/oc` on plain issues.
 */
export function parseCommand(body: string, isPr: boolean): ParsedCommand | null {
  const text = body.replace(/^\s+/, "");
  if (isTokenStart(text, OC_TOKEN)) {
    const prompt = text.slice(OC_TOKEN.length).replace(/^\s+/, "");
    if (prompt === "") return { kind: "unsupported", reason: OC_USAGE };
    return { kind: "oc", prompt };
  }
  if (isTokenStart(text, REVIEW_TOKEN)) {
    if (!isPr) return { kind: "unsupported", reason: REVIEW_ON_ISSUE_REASON };
    return { kind: "review" };
  }
  return null;
}

/** True when `text` starts with `token` followed by whitespace or end-of-string. */
function isTokenStart(text: string, token: string): boolean {
  if (!text.startsWith(token)) return false;
  const next = text.charAt(token.length);
  return next === "" || /\s/.test(next);
}
