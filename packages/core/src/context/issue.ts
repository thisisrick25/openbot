import { makeLogger } from "../log.js";
import type { CommentRef, IssueContext, OctokitLike } from "../types.js";

const log = makeLogger("context.issue");

/** Parameters for {@link fetchIssueContext}. */
export interface FetchIssueContextParams {
  owner: string;
  repo: string;
  number: number;
}

/**
 * Assemble the context for a plain-issue run (`/oc` only): issue meta and
 * comments. No diff is involved.
 */
export async function fetchIssueContext(
  octokit: OctokitLike,
  { owner, repo, number }: FetchIssueContextParams,
): Promise<IssueContext> {
  const [issue, commentsResponse] = await Promise.all([
    octokit.issues.get({ owner, repo, issue_number: number }),
    octokit.issues.listComments({ owner, repo, issue_number: number, per_page: 100 }),
  ]);

  const comments: CommentRef[] = commentsResponse.data.map((c: any) => ({
    author: c.user?.login ?? "",
    body: c.body ?? "",
  }));

  log.debug({ owner, repo, number, comments: comments.length }, "issue context: fetched");
  return {
    number,
    title: issue.data.title ?? "",
    body: issue.data.body ?? "",
    author: issue.data.user?.login ?? "",
    comments,
  };
}
