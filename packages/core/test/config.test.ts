import { describe, expect, it } from "vitest";

import { loadRepoConfig } from "../src/config/load.js";
import { DEFAULT_REPO_CONFIG, repoConfigSchema } from "../src/config/schema.js";
import type { OctokitLike } from "../src/types.js";

/** The params our loader passes to `octokit.repos.getContent`. */
type GetContentParams = { owner: string; repo: string; path: string; ref: string };

/**
 * Structural mock of the one Octokit method the loader uses (see `OctokitLike`:
 * tests pass structural mocks; production passes a Probot-authenticated instance).
 * Octokit wraps responses in { data: ... }.
 */
function mockOctokit(respond: (params: GetContentParams) => Promise<{ data: unknown }>): {
  octokit: OctokitLike;
  calls: GetContentParams[];
} {
  const calls: GetContentParams[] = [];
  const octokit = {
    repos: {
      getContent: async (params: GetContentParams) => {
        calls.push(params);
        return respond(params);
      },
    },
  } as unknown as OctokitLike;
  return { octokit, calls };
}

/** Shape of a successful `repos.getContent` response for a small text file. */
function base64File(text: string): unknown {
  return { type: "file", encoding: "base64", content: Buffer.from(text, "utf8").toString("base64") };
}

const REF = { owner: "acme", repo: "widget", ref: "main" };

describe("loadRepoConfig", () => {
  it("returns defaults when config missing", async () => {
    const { octokit, calls } = mockOctokit(async () => {
      throw Object.assign(new Error("Not Found"), { status: 404 });
    });

    const config = await loadRepoConfig(octokit, REF);

    expect(config).toEqual(DEFAULT_REPO_CONFIG);
    expect(calls).toEqual([
      { owner: "acme", repo: "widget", path: ".github/openbot.yml", ref: "main" },
    ]);
  });

  it("returns defaults on invalid config (malformed yaml / schema violation)", async () => {
    const malformed = mockOctokit(async () => ({ data: base64File("modes:\n\treview: true") }));
    const violating = mockOctokit(async () => ({ data: base64File('max_diff_bytes: "way too many"') }));

    await expect(loadRepoConfig(malformed.octokit, REF)).resolves.toEqual(DEFAULT_REPO_CONFIG);
    await expect(loadRepoConfig(violating.octokit, REF)).resolves.toEqual(DEFAULT_REPO_CONFIG);
  });

  it("parses valid config with overrides", async () => {
    const { octokit } = mockOctokit(async () => ({
      data: base64File(
        [
          "model: test-model",
          "max_runs_per_day: 7",
          "max_diff_bytes: 50000",
          "auto_review_on: [opened, synchronize]",
        ].join("\n"),
      ),
    }));

    const config = await loadRepoConfig(octokit, REF);

    expect(config).toEqual({
      modes: { review: true, oc: true, auto_review: false, triage: false, act: false },
      model: "test-model",
      max_runs_per_day: 7,
      max_diff_bytes: 50000,
      auto_review_on: ["opened", "synchronize"],
      triage_label_allowlist: [],
    });
  });
});

describe("repoConfigSchema", () => {
  it("produces the documented defaults for an empty document", () => {
    expect(repoConfigSchema.parse({})).toEqual(DEFAULT_REPO_CONFIG);
  });

  it("strips unknown fields and keeps overrides", () => {
    const input: unknown = { model: "m", surprise: true };
    const parsed = repoConfigSchema.parse(input);
    expect(parsed).toEqual({ ...DEFAULT_REPO_CONFIG, model: "m" });
    expect("surprise" in parsed).toBe(false);
  });
});
