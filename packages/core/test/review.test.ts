import { describe, expect, it } from "vitest";

import { commentableLines, parseDiffLines } from "../src/review/diff-lines.js";
import { normalizeFindings, parseReviewOutput, renderReview } from "../src/review/findings.js";
import type { Finding } from "../src/review/findings.js";
import type { PrContext } from "../src/types.js";

const DIFF = [
  "diff --git a/src/a.ts b/src/a.ts",
  "index 1..2 100644",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -10,4 +10,5 @@ export function a() {",
  " const x = 1;", // 10
  "-const y = 2;",
  "+const y = 3;", // 11
  "+++counter;", // 12 (added line whose content starts with "++")
  " return x;", // 13
  "\\ No newline at end of file",
  "@@ -40,2 +41,2 @@",
  " tail();", // 41
  "+more();", // 42
  "diff --git a/gone.ts b/gone.ts",
  "deleted file mode 100644",
  "--- a/gone.ts",
  "+++ /dev/null",
  "@@ -1 +0,0 @@",
  "-bye();",
].join("\n");

function ctx(overrides: Partial<PrContext> = {}): PrContext {
  return {
    number: 1,
    title: "t",
    body: "",
    author: "a",
    headSha: "head",
    baseSha: "base",
    baseRef: "main",
    diff: DIFF,
    files: [],
    truncated: false,
    comments: [],
    ...overrides,
  };
}

describe("parseDiffLines", () => {
  it("collects new-side added and context lines per file", () => {
    const map = parseDiffLines(DIFF);
    expect([...(map.get("src/a.ts") ?? [])].sort((p, q) => p - q)).toEqual([10, 11, 12, 13, 41, 42]);
    expect(map.has("gone.ts")).toBe(false);
  });

  it("uses per-file patches when the context is truncated", () => {
    const map = commentableLines(
      ctx({ diff: "", truncated: true, files: [{ filename: "b.ts", patch: "@@ -1,1 +5,2 @@\n x\n+y" }] }),
    );
    expect([...(map.get("b.ts") ?? [])]).toEqual([5, 6]);
  });
});

const finding = (over: Partial<Finding> = {}): Finding => ({
  path: "src/a.ts",
  line: 11,
  severity: "warning",
  title: "Off by one",
  body: "Loop skips the last element.",
  ...over,
});

describe("parseReviewOutput", () => {
  it("parses the last fenced json block and ignores surrounding prose", () => {
    const text = [
      "I looked at the files.",
      "```json",
      '{"summary":"old","findings":[]}',
      "```",
      "Final:",
      "```json",
      JSON.stringify({ summary: "Risky retry.", findings: [finding()] }),
      "```",
    ].join("\n");
    expect(parseReviewOutput(text)).toEqual({ summary: "Risky retry.", findings: [finding()] });
  });

  it("accepts bare JSON", () => {
    expect(parseReviewOutput('{"summary":"ok","findings":[]}')).toEqual({ summary: "ok", findings: [] });
  });

  it("returns null when there is no valid review JSON", () => {
    expect(parseReviewOutput("Looks fine to me.")).toBeNull();
    expect(parseReviewOutput("```json\n{not json}\n```")).toBeNull();
    expect(parseReviewOutput('```json\n{"findings":"nope"}\n```')).toBeNull();
  });

  it("drops malformed findings individually and maps severity aliases", () => {
    const text = JSON.stringify({
      summary: "s",
      findings: [
        finding(),
        { path: "x.ts", title: "no line" },
        finding({ severity: "nit" as Finding["severity"] }),
        finding({ severity: "bogus" as Finding["severity"] }),
      ],
    });
    const out = parseReviewOutput(text);
    expect(out?.findings.map((f) => f.severity)).toEqual(["warning", "suggestion"]);
  });
});

describe("normalizeFindings", () => {
  it("downgrades blocking findings without evidence", () => {
    const out = normalizeFindings([
      finding({ severity: "blocking" }),
      finding({ severity: "blocking", evidence: "null deref at a.ts:11" }),
    ]);
    expect(out.map((f) => [f.severity, f.evidence])).toEqual([
      ["blocking", "null deref at a.ts:11"],
      ["warning", undefined],
    ]);
  });

  it("drops minor findings in test files but keeps warnings there", () => {
    const out = normalizeFindings([
      finding({ path: "test/a.test.ts", severity: "suggestion" }),
      finding({ path: "src/a.spec.ts", severity: "question" }),
      finding({ path: "test/a.test.ts", severity: "warning" }),
    ]);
    expect(out).toEqual([finding({ path: "test/a.test.ts", severity: "warning" })]);
  });

  it("keeps at most one question and sorts by severity", () => {
    const out = normalizeFindings([
      finding({ severity: "question", title: "q1" }),
      finding({ severity: "question", title: "q2" }),
      finding({ severity: "suggestion" }),
      finding({ severity: "blocking", evidence: "e" }),
    ]);
    expect(out.map((f) => f.severity)).toEqual(["blocking", "suggestion", "question"]);
    expect(out.find((f) => f.severity === "question")?.title).toBe("q1");
  });
});

describe("renderReview", () => {
  const lines = parseDiffLines(DIFF);

  it("says LGTM when there are no findings", () => {
    const { body, comments } = renderReview({ summary: "Small, safe change.", findings: [] }, lines);
    expect(body.split("\n")[0]).toBe("**LGTM** — no issues found.");
    expect(body).toContain("Small, safe change.");
    expect(comments).toEqual([]);
  });

  it("computes the verdict line from the findings", () => {
    const { body } = renderReview(
      {
        summary: "s",
        findings: [
          finding({ severity: "blocking", evidence: "e" }),
          finding({ line: 12 }),
          finding({ line: 13 }),
          finding({ severity: "suggestion" }),
        ],
      },
      lines,
    );
    expect(body.split("\n")[0]).toBe("**Review:** 4 findings (1 blocking, 2 warnings, 1 suggestion).");
  });

  it("posts blocking and warning findings inline with a severity tag", () => {
    const { body, comments } = renderReview(
      { summary: "s", findings: [finding({ suggestion: "const y = 4;" })] },
      lines,
    );
    expect(comments).toHaveLength(1);
    expect(comments[0]).toMatchObject({ path: "src/a.ts", line: 11, side: "RIGHT" });
    expect(comments[0]?.body.startsWith("**[WARNING]** Off by one")).toBe(true);
    expect(comments[0]?.body).toContain("```suggestion\nconst y = 4;\n```");
    expect(body).not.toContain("Off by one");
  });

  it("moves an inline finding to the nearest commentable line within 5 and drops its suggestion", () => {
    const { comments } = renderReview(
      { summary: "s", findings: [finding({ line: 16, suggestion: "x" })] },
      lines,
    );
    expect(comments[0]?.line).toBe(13);
    expect(comments[0]?.body).not.toContain("```suggestion");
    expect(comments[0]?.body).toContain("line 16");
  });

  it("lists unplaceable inline findings and minor findings in the summary", () => {
    const { body, comments } = renderReview(
      {
        summary: "s",
        findings: [
          finding({ line: 30, title: "Far away" }),
          finding({ path: "other.ts", title: "Other file" }),
          finding({ severity: "suggestion", title: "Rename" }),
        ],
      },
      lines,
    );
    expect(comments).toEqual([]);
    expect(body).toContain("Findings outside the diff");
    expect(body).toContain("**[WARNING]** `src/a.ts:30` Far away");
    expect(body).toContain("**[WARNING]** `other.ts:11` Other file");
    expect(body).toContain("Other findings");
    expect(body).toContain("**[SUGGESTION]** `src/a.ts:11` Rename");
  });
});
