import { z } from "zod";

import { fenceCode } from "../prompts/review.js";
import type { ReviewComment } from "../types.js";
import type { CommentableLines } from "./diff-lines.js";

/**
 * Structured review output.
 *
 * The model ends its `/review` reply with one fenced JSON block of shape
 * {@link ReviewOutput}. The code — not the model — computes the verdict line,
 * applies the severity policy, and decides which findings become inline
 * review comments and which are listed in the summary body.
 */

/** Severity, highest first. */
export const SEVERITIES = ["blocking", "warning", "suggestion", "question"] as const;
export type Severity = (typeof SEVERITIES)[number];

export interface Finding {
  path: string;
  /** Line number in the NEW (head) version of the file. */
  line: number;
  severity: Severity;
  title: string;
  body: string;
  /** Concrete proof (code path, input, trace). Required for `blocking`. */
  evidence?: string;
  /** Replacement text for exactly the line `line`. */
  suggestion?: string;
}

export interface ReviewOutput {
  summary: string;
  findings: Finding[];
}

/** Hard cap on findings kept after normalization. */
export const MAX_FINDINGS = 10;

/** Max distance an inline finding may move to land on a commentable line. */
const MAX_LINE_SHIFT = 5;

const SEVERITY_ALIASES: Record<string, Severity> = {
  blocking: "blocking",
  blocker: "blocking",
  critical: "blocking",
  high: "blocking",
  warning: "warning",
  medium: "warning",
  suggestion: "suggestion",
  nit: "suggestion",
  info: "suggestion",
  low: "suggestion",
  question: "question",
};

const optionalText = z
  .string()
  .optional()
  .transform((s) => (s !== undefined && s.trim() !== "" ? s : undefined));

const findingSchema = z.object({
  path: z.string().trim().min(1).transform((p) => p.replace(/^\.?\//, "")),
  line: z.coerce.number().int().positive(),
  severity: z
    .string()
    .transform((s) => SEVERITY_ALIASES[s.trim().toLowerCase()])
    .pipe(z.enum(SEVERITIES)),
  title: z.string().trim().min(1),
  body: z.string().default(""),
  evidence: optionalText,
  suggestion: optionalText,
});

const outputSchema = z.object({
  summary: z.string().default(""),
  findings: z.array(z.unknown()),
});

function tryJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * Extract the review JSON from the model's final text: the LAST fenced code
 * block that parses as a review object, else the whole text as bare JSON.
 * Malformed individual findings are dropped; a missing or malformed envelope
 * yields `null` (the caller then falls back to posting the plain text).
 */
export function parseReviewOutput(text: string): ReviewOutput | null {
  const candidates: string[] = [];
  const fence = /(`{3,})[^\n`]*\n([\s\S]*?)\n\1/g;
  for (const match of text.matchAll(fence)) {
    candidates.push(match[2] ?? "");
  }
  candidates.reverse();
  candidates.push(text.trim());

  for (const candidate of candidates) {
    const envelope = outputSchema.safeParse(tryJson(candidate));
    if (!envelope.success) continue;
    const findings: Finding[] = [];
    for (const raw of envelope.data.findings) {
      const parsed = findingSchema.safeParse(raw);
      if (parsed.success) findings.push(parsed.data as Finding);
    }
    return { summary: envelope.data.summary.trim(), findings };
  }
  return null;
}

const TEST_PATH = /(^|\/)(tests?|__tests__|spec|specs)\/|\.(test|spec)\.[^/]+$|_test\.[^/]+$|(^|\/)test_[^/]+\.py$/i;

const rank = (s: Severity): number => SEVERITIES.indexOf(s);

/**
 * Apply the severity policy:
 * - `blocking` without evidence is downgraded to `warning`;
 * - findings in test files are dropped unless `blocking`/`warning`;
 * - at most one `question` is kept;
 * - sorted by severity (stable), capped at {@link MAX_FINDINGS}.
 */
export function normalizeFindings(findings: ReadonlyArray<Finding>): Finding[] {
  let questions = 0;
  const kept: Finding[] = [];
  for (const original of findings) {
    const f: Finding = { ...original };
    if (f.severity === "blocking" && f.evidence === undefined) f.severity = "warning";
    if (TEST_PATH.test(f.path) && rank(f.severity) > rank("warning")) continue;
    if (f.severity === "question" && ++questions > 1) continue;
    kept.push(f);
  }
  return kept
    .map((f, i) => ({ f, i }))
    .sort((a, b) => rank(a.f.severity) - rank(b.f.severity) || a.i - b.i)
    .map(({ f }) => f)
    .slice(0, MAX_FINDINGS);
}

const tag = (s: Severity): string => `**[${s.toUpperCase()}]**`;

function plural(n: number, word: string): string {
  if (word === "blocking") return `${n} blocking`;
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/** The verdict line, computed from the (normalized) findings. */
export function verdictLine(findings: ReadonlyArray<Finding>): string {
  if (findings.length === 0) return "**LGTM** — no issues found.";
  const parts = SEVERITIES.map((s) => [s, findings.filter((f) => f.severity === s).length] as const)
    .filter(([, n]) => n > 0)
    .map(([s, n]) => plural(n, s));
  return `**Review:** ${plural(findings.length, "finding")} (${parts.join(", ")}).`;
}

function placeLine(line: number, lines: Map<number, string> | undefined): number | undefined {
  if (lines === undefined) return undefined;
  if (lines.has(line)) return line;
  for (let d = 1; d <= MAX_LINE_SHIFT; d++) {
    if (lines.has(line - d)) return line - d;
    if (lines.has(line + d)) return line + d;
  }
  return undefined;
}

function detail(f: Finding): string[] {
  const out: string[] = [];
  if (f.body.trim() !== "") out.push(f.body.trim());
  if (f.evidence !== undefined) out.push(`**Evidence:** ${f.evidence.trim()}`);
  return out;
}

/** Files whose content is prose, where a sentence is a valid replacement line. */
const PROSE_FILE = /\.(md|mdx|markdown|txt|rst|adoc)$/i;

const PLAIN_WORD = /^[("'`]*[A-Za-z][A-Za-z'-]*[)"'`,.;!?]*$/;

/**
 * Heuristic: does `text` read as a sentence rather than as code? Weak models
 * sometimes describe the fix in the `suggestion` field instead of writing the
 * replacement line. A sentence starts with a plain word, is mostly plain
 * words, and either starts capitalised or ends with sentence punctuation.
 */
function looksLikeProse(text: string): boolean {
  const tokens = text.trim().split(/\s+/);
  const first = tokens[0] ?? "";
  if (tokens.length < 6 || !/^[A-Za-z]+$/.test(first)) return false;
  const plain = tokens.filter((t) => PLAIN_WORD.test(t)).length;
  if (plain / tokens.length < 0.7) return false;
  return /^[A-Z][a-z]+$/.test(first) || /[.!?]$/.test(text.trim());
}

const indentOf = (s: string): string => /^[ \t]*/.exec(s)?.[0] ?? "";

/**
 * Render a finding's `suggestion` for an inline comment on the line whose
 * current text is `current`. A GitHub suggestion block replaces that line
 * verbatim when applied, so one is only emitted for a one-line replacement
 * that keeps the line's indentation. Anything else is shown without the
 * "apply" button: a sentence as plain text, other code as a plain code block.
 * A suggestion identical to the current line is dropped.
 */
function suggestionParts(suggestion: string, current: string, path: string): string[] {
  const text = suggestion.replace(/\r?\n$/, "");
  if (text.trimEnd() === current.trimEnd()) return [];
  if (!PROSE_FILE.test(path) && looksLikeProse(text)) return [`**Suggested fix:** ${text.trim()}`];
  if (text.includes("\n") || indentOf(text) !== indentOf(current)) {
    return ["**Suggested fix:**", fenceCode(text)];
  }
  return [fenceCode(text, "suggestion")];
}

function listItem(f: Finding): string {
  const head = `- ${tag(f.severity)} \`${f.path}:${f.line}\` ${f.title}`;
  const rest = detail(f).map((p) => p.replace(/\n/g, "\n  "));
  return [head, ...rest.map((p) => `  ${p}`)].join("\n");
}

/**
 * Turn a parsed review into a review body plus inline comments.
 *
 * `blocking`/`warning` findings become inline comments on the reviewed
 * commit when their line (or one within 5 lines) is commentable; a moved
 * finding notes its original line and drops its `suggestion` block (a
 * suggestion only applies to the exact line it was written for). On the
 * exact line, a suggestion block is emitted only when the text can replace
 * that line (see {@link suggestionParts}). Inline
 * findings that cannot be placed are listed under "Findings outside the
 * diff"; `suggestion`/`question` findings under "Other findings".
 */
export function renderReview(
  output: ReviewOutput,
  commentable: CommentableLines,
): { body: string; comments: ReviewComment[] } {
  const findings = normalizeFindings(output.findings);
  const comments: ReviewComment[] = [];
  const outside: Finding[] = [];
  const other: Finding[] = [];

  for (const f of findings) {
    if (f.severity !== "blocking" && f.severity !== "warning") {
      other.push(f);
      continue;
    }
    const fileLines = commentable.get(f.path);
    const line = placeLine(f.line, fileLines);
    if (line === undefined) {
      outside.push(f);
      continue;
    }
    const parts = [`${tag(f.severity)} ${f.title}`, ...detail(f)];
    if (line !== f.line) {
      parts.push(`_(Refers to line ${f.line}.)_`);
    } else if (f.suggestion !== undefined) {
      parts.push(...suggestionParts(f.suggestion, fileLines?.get(line) ?? "", f.path));
    }
    comments.push({ path: f.path, line, side: "RIGHT", body: parts.join("\n\n") });
  }

  const body: string[] = [verdictLine(findings)];
  if (output.summary !== "") body.push("", output.summary);
  if (outside.length > 0) {
    body.push("", "**Findings outside the diff**", "", ...outside.map(listItem));
  }
  if (other.length > 0) {
    body.push("", "**Other findings**", "", ...other.map(listItem));
  }
  return { body: body.join("\n"), comments };
}
