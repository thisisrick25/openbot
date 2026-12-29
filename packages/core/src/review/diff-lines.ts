import type { PrContext } from "../types.js";

/**
 * Map of file path → new-side (RIGHT) lines that GitHub accepts for inline
 * review comments: added and context lines inside diff hunks, keyed by line
 * number, with the line's text (diff marker removed) as the value.
 */
export type CommentableLines = Map<string, Map<number, string>>;

const HUNK_HEADER = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/** Collect commentable lines of one hunk-bearing patch into `into`. */
function collectPatch(lines: string[], start: number, into: Map<number, string>): number {
  let newLine = 0;
  let inHunk = false;
  let i = start;
  for (; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (line.startsWith("diff --git ")) break;
    const header = HUNK_HEADER.exec(line);
    if (header) {
      newLine = Number(header[1]);
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith("+") || line.startsWith(" ")) {
      into.set(newLine, line.slice(1));
      newLine++;
    }
    // "-" lines exist only on the old side; "\ No newline" is metadata.
  }
  return i;
}

/**
 * Parse a full unified diff (`git diff` format, as returned by GitHub's diff
 * media type). Deleted files (`+++ /dev/null`) have no new side and are
 * omitted. Header lines are only interpreted outside hunks, so an added line
 * whose content starts with `++` is never mistaken for a file header.
 */
export function parseDiffLines(diff: string): CommentableLines {
  const result: CommentableLines = new Map();
  const lines = diff.split(/\r?\n/);
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (!line.startsWith("diff --git ")) {
      i++;
      continue;
    }
    // File header: find "+++ " before the first hunk.
    let path: string | undefined;
    let j = i + 1;
    for (; j < lines.length; j++) {
      const h = lines[j] ?? "";
      if (h.startsWith("diff --git ") || h.startsWith("@@")) break;
      if (h.startsWith("+++ ")) {
        const target = h.slice(4).trim();
        path = target === "/dev/null" ? undefined : target.replace(/^b\//, "");
      }
    }
    const found = new Map<number, string>();
    i = collectPatch(lines, j, found);
    if (path !== undefined && found.size > 0) {
      const existing = result.get(path);
      result.set(path, existing ? new Map([...existing, ...found]) : found);
    }
  }
  return result;
}

/** Parse a single per-file patch (GitHub `pulls.listFiles` `patch` field). */
export function parsePatchLines(patch: string): Map<number, string> {
  const found = new Map<number, string>();
  collectPatch(patch.split(/\r?\n/), 0, found);
  return found;
}

/** Commentable lines for a PR context: raw diff, or per-file patches if truncated. */
export function commentableLines(ctx: PrContext): CommentableLines {
  if (!ctx.truncated) return parseDiffLines(ctx.diff);
  const result: CommentableLines = new Map();
  for (const file of ctx.files) {
    const found = parsePatchLines(file.patch);
    if (found.size > 0) result.set(file.filename, found);
  }
  return result;
}
