import { describe, expect, it } from "vitest";

import { makeLogger } from "../src/log.js";
import type { Outcome, ParsedCommand, RepoConfig } from "../src/types.js";
import { OPENCODE_DEFAULT_VERSION } from "../src/versions.js";

describe("@openbot/core smoke", () => {
  it("pins a stable OpenCode CLI version", () => {
    expect(OPENCODE_DEFAULT_VERSION).toMatch(/^\d+\.\d+\.\d+/);
  });

  it("makeLogger returns a usable pino child logger", () => {
    const log = makeLogger("smoke");
    expect(typeof log.info).toBe("function");
    expect(typeof log.child).toBe("function");
  });

  it("shared types keep their planned shape (compile-time check)", () => {
    const command: ParsedCommand = { kind: "oc", prompt: "explain this diff" };
    const config: RepoConfig = {
      modes: { review: true, oc: true, auto_review: false, triage: false, act: false },
      model: "grok-code",
      max_runs_per_day: 20,
      max_diff_bytes: 100000,
      auto_review_on: [],
      triage_label_allowlist: [],
    };
    const outcome: Outcome = { posted: true, htmlUrl: "https://example.test/1" };

    expect(command.kind).toBe("oc");
    expect(config.max_diff_bytes).toBe(100000);
    expect(outcome).toEqual({ posted: true, htmlUrl: "https://example.test/1" });
  });
});
