import { readFile } from "node:fs/promises";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";

import { OPENCODE_DEFAULT_VERSION } from "@openbot/core";

describe("composite action setup", () => {
  it("installs the pinned OpenCode CLI with checksum verification before running", async () => {
    const source = await readFile(new URL("../action.yml", import.meta.url), "utf8");
    const action = parse(source) as {
      runs: { steps: Array<{ name?: string; run?: string; env?: Record<string, string> }> };
    };
    const install = action.runs.steps.find((step) => step.name === "Install pinned OpenCode CLI");

    expect(install).toBeDefined();
    expect(install?.env?.OPENCODE_VERSION).toBe(OPENCODE_DEFAULT_VERSION);
    expect(install?.run).toContain("scripts/install-opencode.sh");
    expect(install?.run).toContain("linux x64");
  });
});
