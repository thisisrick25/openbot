import { describe, expect, it } from "vitest";

import { DEFAULT_REPO_CONFIG } from "../src/config/schema.js";
import { buildOcPrompt } from "../src/prompts/oc.js";
import { buildReviewPrompt, TRUNCATION_NOTE } from "../src/prompts/review.js";
import type { IssueContext, PrContext } from "../src/types.js";

const DIFF = [
  "diff --git a/src/flux.ts b/src/flux.ts",
  "index 111111..222222 100644",
  "--- a/src/flux.ts",
  "+++ b/src/flux.ts",
  "@@ -1,2 +1,3 @@",
  " export function flux(): string {",
  '+  return "flux";',
  "}",
].join("\n");

/** A line that only exists inside the raw diff — proves the diff is embedded. */
const HUNK_LINE = '+  return "flux";';

function prContext(overrides: Partial<PrContext> = {}): PrContext {
  return {
    number: 7,
    title: "Add widget flux capacitor",
    body: "Fixes the flux capacitor.",
    author: "alice",
    headSha: "abc123",
    baseSha: "def456",
    baseRef: "main",
    diff: DIFF,
    files: [],
    truncated: false,
    comments: [{ author: "bob", body: "Please double-check the retry loop." }],
    ...overrides,
  };
}

/** Assert the markers all appear, in the given order. */
function expectMarkersInOrder(text: string, markers: string[]): void {
  let pos = -1;
  for (const marker of markers) {
    const at = text.indexOf(marker);
    expect(at, `marker ${marker} missing or out of order`).toBeGreaterThan(pos);
    pos = at;
  }
}

describe("buildReviewPrompt", () => {
  it("review prompt contains verdict instruction and diff", () => {
    const prompt = buildReviewPrompt(prContext(), DEFAULT_REPO_CONFIG);

    // All section markers, in the contractual order.
    expectMarkersInOrder(prompt, [
      "## ROLE",
      "## PR METADATA",
      "## COMMENTS",
      "## DIFF",
      "## INSTRUCTIONS",
    ]);

    // A known diff hunk line round-trips into the DIFF section.
    expect(prompt).toContain(HUNK_LINE);

    // PR metadata and comments are present.
    expect(prompt).toContain("- PR number: 7");
    expect(prompt).toContain("Add widget flux capacitor");
    expect(prompt).toContain("@alice");
    expect(prompt).toContain("@bob: Please double-check the retry loop.");

    // Read-only framing and untrusted-content framing.
    expect(prompt).toContain("READ-ONLY");
    expect(prompt).toContain("UNTRUSTED DATA");

    // Structured output contract: one fenced JSON block with the findings
    // schema; the verdict is computed in code, so the model must not write one.
    expect(prompt).toContain("```json");
    expect(prompt).toContain('"findings"');
    for (const severity of ["blocking", "warning", "suggestion", "question"]) {
      expect(prompt).toContain(`\`${severity}\``);
    }
    expect(prompt).toContain("evidence");
    expect(prompt).toContain("Verify every finding");
    // The `suggestion` example is a line of code, not a sentence the model
    // could imitate, and the rules say so explicitly.
    expect(prompt).toContain('"suggestion": "  return items.length - 1;"');
    expect(prompt).not.toContain("Optional exact replacement text");
    expect(prompt).toContain("never a description");
    // Noise rules: no praise / restating, skip what CI catches.
    expect(prompt).toContain("Do not praise");
    expect(prompt).toContain("CI");
    expect(prompt).not.toContain("what is good");

    // Not truncated: the truncation note must be absent.
    expect(prompt).not.toContain(TRUNCATION_NOTE);
    expect(prompt).not.toContain("## CHANGED FILES");
  });

  it("notes truncation in review prompt", () => {
    const ctx = prContext({
      // Over budget: fetchPrContext withholds the raw diff entirely.
      diff: "",
      truncated: true,
      files: [
        { filename: "src/big.ts", patch: "+const big = 1;\n+const bigger = 2;" },
        { filename: "src/small.ts", patch: "+const small = 3;" },
      ],
    });

    const prompt = buildReviewPrompt(ctx, DEFAULT_REPO_CONFIG);

    // The contractual note is present, verbatim, on its own line.
    expect(prompt).toContain(`\n${TRUNCATION_NOTE}`);
    expect(prompt).toContain("## CHANGED FILES");
    expect(prompt).toContain("src/big.ts");
    expect(prompt).toContain("+const bigger = 2;");
    expect(prompt).toContain("src/small.ts");

    // The raw diff is absent: no DIFF section, no raw diff header.
    expect(prompt).not.toContain("## DIFF");
    expect(prompt).not.toContain("diff --git");

    // The note is the final line of the diff section: only the INSTRUCTIONS
    // heading follows it.
    expect(prompt).toMatch(
      /\*\*Note: diff was truncated to the largest files\.\*\*\n\n## INSTRUCTIONS/,
    );
  });
});

describe("buildOcPrompt", () => {
  it("oc prompt embeds user instruction verbatim", () => {
    const userPrompt = "修复这个 bug：\n1. 先复现\n2. 修复\n谢谢 — émojis 🎉 and `ticks`";

    const prompt = buildOcPrompt(prContext(), userPrompt, DEFAULT_REPO_CONFIG);

    expect(prompt).toContain("## CONTEXT");
    expect(prompt).toContain("USER INSTRUCTION:");
    expect(prompt).toContain("READ-ONLY");
    expect(prompt).toContain("UNTRUSTED DATA");

    // Reply style: direct, cited, no chatbot tail.
    expect(prompt).toContain("`path:line`");
    expect(prompt).toContain("Do not end with offers");

    // PR context: the diff rides along inside CONTEXT.
    expect(prompt).toContain("## DIFF");
    expect(prompt).toContain(HUNK_LINE);

    // The user prompt is the exact tail of the prompt. Byte-for-byte round
    // trip: identical UTF-8 bytes, not merely visually equal text.
    const marker = "USER INSTRUCTION:\n";
    const start = prompt.indexOf(marker) + marker.length;
    const tail = prompt.slice(start);
    expect(Buffer.from(tail, "utf8").equals(Buffer.from(userPrompt, "utf8"))).toBe(true);
  });

  it("oc prompt on a plain issue omits diff sections", () => {
    const issueCtx: IssueContext = {
      number: 42,
      title: "Bot posts duplicates",
      body: "Sometimes the same review is posted twice.",
      author: "carol",
      comments: [{ author: "dave", body: "Repro: comment twice quickly." }],
    };

    const prompt = buildOcPrompt(issueCtx, "Find the likely root cause.", DEFAULT_REPO_CONFIG);

    expect(prompt).toContain("## CONTEXT");
    expect(prompt).toContain("- Issue number: 42");
    expect(prompt).toContain("@dave: Repro: comment twice quickly.");
    expect(prompt).not.toContain("## DIFF");
    expect(prompt).not.toContain("## CHANGED FILES");
    // Review-only contract never leaks into the oc prompt.
    expect(prompt).not.toContain("verdict line");
    expect(prompt).not.toContain('"findings"');

    // The instruction still round-trips byte-for-byte as the exact tail.
    expect(prompt.endsWith("Find the likely root cause.")).toBe(true);
    const marker = "USER INSTRUCTION:\n";
    const tail = prompt.slice(prompt.indexOf(marker) + marker.length);
    expect(tail).toBe("Find the likely root cause.");
  });
});
