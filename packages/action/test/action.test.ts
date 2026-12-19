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

  it("maps platform keys to the pinned checksum variable names", async () => {
    const installer = await readFile(
      new URL("../../../scripts/install-opencode.sh", import.meta.url),
      "utf8",
    );

    expect(installer).toContain('key="${OS}_${ARCH}"');
    expect(installer).toContain("PINNED_SHA256_opencode_2_6_1_linux_x64=");
    expect(installer).toContain("PINNED_SHA256_opencode_2_6_1_linux_arm64=");
  });
});
