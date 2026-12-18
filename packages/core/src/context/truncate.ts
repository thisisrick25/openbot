/**
 * One changed file as returned by the GitHub "list pull request files"
 * endpoint, narrowed to the two fields the review prompt needs. Binary files
 * (no `patch`) never reach this shape — the caller filters them out first.
 */
export interface FilePatch {
  filename: string;
  patch: string;
}

/**
 * Select the file patches that fit in `budgetBytes`.
 *
 * Sorts by patch size (largest first; ties keep input order — `Array.sort`
 * is stable in Node 22) and greedily takes every file whose patch still fits
 * in the remaining budget. A file that alone would not fit is skipped, but
 * smaller later files can still be selected, so the budget is used as fully
 * as possible and the review always covers the largest changes.
 *
 * Sizes are measured in UTF-8 bytes (`Buffer.byteLength`), so the
 * `max_diff_bytes` cap is a real byte cap even for multibyte content.
 */
export function selectFiles(
  files: ReadonlyArray<FilePatch>,
  budgetBytes: number,
): FilePatch[] {
  if (!Number.isFinite(budgetBytes) || budgetBytes <= 0 || files.length === 0) {
    return [];
  }

  const sorted = [...files].sort(
    (a, b) => Buffer.byteLength(b.patch, "utf8") - Buffer.byteLength(a.patch, "utf8"),
  );

  const selected: FilePatch[] = [];
  let total = 0;
  for (const file of sorted) {
    const size = Buffer.byteLength(file.patch, "utf8");
    if (total + size <= budgetBytes) {
      selected.push(file);
      total += size;
    }
  }
  return selected;
}
