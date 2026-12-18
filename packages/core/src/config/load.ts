import { parse as parseYaml } from "yaml";

import { makeLogger } from "../log.js";
import type { OctokitLike, RepoConfig } from "../types.js";
import { DEFAULT_REPO_CONFIG, repoConfigSchema } from "./schema.js";

const logger = makeLogger("config");

/** Location of the per-repo config file, resolved against the requested ref. */
const REPO_CONFIG_PATH = ".github/openbot.yml";

/**
 * Load `.github/openbot.yml` from `repoRef.ref` (callers must pass the BASE
 * ref for PR jobs — never the PR's own head, per the global constraints).
 *
 * Never throws: any failure — missing file, non-file content, malformed YAML,
 * schema violation — falls back to `DEFAULT_REPO_CONFIG` with a warning.
 */
export async function loadRepoConfig(
  octokit: OctokitLike,
  repoRef: { owner: string; repo: string; ref: string },
): Promise<RepoConfig> {
  const { owner, repo, ref } = repoRef;
  try {
    const response = await octokit.repos.getContent({ owner, repo, path: REPO_CONFIG_PATH, ref });
    const yamlText = extractBase64File(response.data);
    if (yamlText === null) {
      logger.warn(
        { owner, repo, ref },
        `repo config at ${REPO_CONFIG_PATH} is missing or not a plain file; using defaults`,
      );
      return DEFAULT_REPO_CONFIG;
    }
    const parsed = repoConfigSchema.safeParse(parseYaml(yamlText));
    if (!parsed.success) {
      logger.warn(
        { owner, repo, ref, issues: parsed.error.issues },
        `invalid ${REPO_CONFIG_PATH}; using defaults`,
      );
      return DEFAULT_REPO_CONFIG;
    }
    return parsed.data;
  } catch (err) {
    logger.warn({ owner, repo, ref, err }, `failed to load ${REPO_CONFIG_PATH}; using defaults`);
    return DEFAULT_REPO_CONFIG;
  }
}

/**
 * Pull UTF-8 text out of a `repos.getContent` response for a small text file
 * (the API returns `encoding: "base64"` for files up to 1 MB). Returns null
 * for anything else: directories, arrays, submodules, oversized files, etc.
 */
function extractBase64File(data: unknown): string | null {
  if (typeof data !== "object" || data === null) return null;
  if (!("type" in data) || data.type !== "file") return null;
  if (!("encoding" in data) || data.encoding !== "base64") return null;
  if (!("content" in data) || typeof data.content !== "string") return null;
  return Buffer.from(data.content, "base64").toString("utf8");
}
