import { makeLogger } from "../log.js";
import type { CommentRef, OctokitLike, PrContext } from "../types.js";
import { selectFiles } from "./truncate.js";

const log = makeLogger("context.pr");

/** Parameters for {@link fetchPrContext}. */
export interface FetchPrContextParams {
  owner: string;
  repo: string;
  number: number;
  /** Diff cap in bytes (`max_diff_bytes` from the repo config). */
  maxDiffBytes: number;
}

/**
 * Assemble the context for a PR run: PR meta, the unified diff, and issue
 * comments.
 *
 * Truncation rule (global constraint, `max_diff_bytes` default 100000):
 * - full diff <= `maxDiffBytes` -> `diff` holds the whole diff,
 *   `truncated: false`, `files: []`.
 * - otherwise -> `diff: ""`, `truncated: true`, and `files` holds the
 *   `selectFiles` selection from `pulls.listFiles`, so the review prompt can
 *   carry the largest patches that fit the budget. Task 9 renders the
 *   truncation note in the prompt whenever `truncated` is true.
 */
export async function fetchPrContext(
  octokit: OctokitLike,
  { owner, repo, number, maxDiffBytes }: FetchPrContextParams,
): Promise<PrContext> {
  // Meta, raw diff, and comments are independent — fetch them together.
  const [pull, diffResponse, commentsResponse] = await Promise.all([
    octokit.pulls.get({ owner, repo, pull_number: number }),
    // Raw unified diff via the diff media type; `data` is the diff string.
    octokit.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", {
      owner,
      repo,
      pull_number: number,
      mediaType: { format: "diff" },
    }),
    octokit.issues.listComments({ owner, repo, issue_number: number, per_page: 100 }),
  ]);

  const data = pull.data;
  const comments: CommentRef[] = commentsResponse.data.map((c: any) => ({
    author: c.user?.login ?? "",
    body: c.body ?? "",
  }));

  const base = {
    number,
    title: data.title ?? "",
    body: data.body ?? "",
    author: data.user?.login ?? "",
    headSha: data.head?.sha ?? "",
    baseSha: data.base?.sha ?? "",
    baseRef: data.base?.ref ?? "",
    comments,
  };

  // The diff media type returns the raw diff as a string; anything else is
  // treated as no diff rather than crashing the job.
  const diff = typeof diffResponse.data === "string" ? diffResponse.data : "";

  // The cap is a byte cap: measure in UTF-8 bytes, not UTF-16 code units.
  if (Buffer.byteLength(diff, "utf8") <= maxDiffBytes) {
    log.debug({ owner, repo, number }, "pr context: diff within budget");
    return { ...base, diff, files: [], truncated: false };
  }

  // Over budget: withhold the full diff entirely and select per-file patches.
  const listed = await octokit.pulls.listFiles({ owner, repo, pull_number: number, per_page: 100 });
  // Binary files (no string `patch`) cannot be shown to the agent; drop them.
  const files = selectFiles(
    listed.data.flatMap((f: any) =>
      typeof f.patch === "string" ? [{ filename: f.filename, patch: f.patch }] : [],
    ),
    maxDiffBytes,
  );
  log.info(
    { owner, repo, number, selectedFiles: files.length, maxDiffBytes },
    "pr context: diff exceeded max_diff_bytes, selecting per-file patches",
  );
  return { ...base, diff: "", files, truncated: true };
}
