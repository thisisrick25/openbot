import { z } from "zod";

import type { RepoConfig } from "../types.js";

/**
 * Zod schema for the per-repo config file `.github/openbot.yml`.
 *
 * Every field is optional in the file; omitted fields fall back to the
 * documented defaults. Unknown fields are stripped (the `z.object` default —
 * the explicit `.strip()` method is deprecated in zod 4), so repos can keep
 * extra YAML keys without breaking the loader.
 */
export const repoConfigSchema = z.object({
  modes: z
    .object({
      review: z.boolean().default(true),
      oc: z.boolean().default(true),
      auto_review: z.boolean().default(false),
      triage: z.boolean().default(false),
      act: z.boolean().default(false),
    })
    .default({ review: true, oc: true, auto_review: false, triage: false, act: false }),
  model: z.string().default(""),
  max_runs_per_day: z.number().int().positive().default(20),
  max_diff_bytes: z.number().int().positive().default(100000),
  auto_review_on: z.array(z.string()).default(["opened"]),
  triage_label_allowlist: z.array(z.string()).default([]),
});

/**
 * The config a repo gets when it has no config (or an unreadable one).
 * Derived from the schema itself so defaults can never drift apart, and the
 * `RepoConfig` annotation pins the shape to the Task 1 type contract.
 */
export const DEFAULT_REPO_CONFIG: RepoConfig = repoConfigSchema.parse({});
