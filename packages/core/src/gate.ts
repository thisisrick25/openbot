import { makeLogger } from "./log.js";
import type { OctokitLike } from "./types.js";

const log = makeLogger("gate");

/**
 * Permission levels that may trigger openbot runs. Anything else — including
 * `triage`, `read`, and `none` — is denied. Global constraint: this gate is
 * unconditional; no repo config can relax it.
 */
const WRITE_LEVELS: ReadonlySet<string> = new Set(["admin", "maintain", "write"]);

/**
 * True iff `username` is a collaborator whose permission level on the repo is
 * `admin`, `maintain`, or `write`, per `repos.getCollaboratorPermissionLevel`.
 *
 * Security invariant (fail closed): an API error, a missing or malformed
 * permission payload, a malformed client, or unusable input all resolve to
 * `false`. Only an exact, lowercase, known-good `admin`/`maintain`/`write`
 * response grants access.
 */
export async function checkWriteAccess(
  octokit: OctokitLike,
  repo: { owner: string; repo: string },
  username: string,
): Promise<boolean> {
  // Blank/absent username (malformed trigger payload) is denied up front,
  // without spending an API call.
  if (typeof username !== "string" || username.trim() === "") {
    log.warn({ owner: repo.owner, repo: repo.repo }, "gate: blank username, denying");
    return false;
  }

  try {
    const { data } = await octokit.repos.getCollaboratorPermissionLevel({
      owner: repo.owner,
      repo: repo.repo,
      username,
    });
    // Exact match against the allowed levels; missing, non-string, or
    // non-canonical-case values deny (fail closed).
    const permission: unknown = data?.permission;
    const allowed = typeof permission === "string" && WRITE_LEVELS.has(permission);
    log.info(
      { owner: repo.owner, repo: repo.repo, username, permission, allowed },
      "gate: permission check",
    );
    return allowed;
  } catch (err) {
    log.warn(
      { err, owner: repo.owner, repo: repo.repo, username },
      "gate: permission check failed, denying (fail closed)",
    );
    return false;
  }
}
