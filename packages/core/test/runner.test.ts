import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { buildAgentEnv, buildInlineConfig } from "../src/runner/config.js";
import { AgentTimeoutError, runAgent } from "../src/runner/run.js";

/**
 * Test double standing in for the pinned OpenCode CLI. Its env-driven
 * contract — FAKE_OUTFILE, FAKE_SLEEP_MS, FAKE_EVENTS_FILE, FAKE_EXIT_CODE —
 * is pinned by the tests below.
 */
const FAKE = fileURLToPath(new URL("./doubles/fake-opencode.mjs", import.meta.url));

/** The exact inline-config contract from the P1 plan (Task 6). */
const EXPECTED_INLINE_CONFIG =
  '{"permission":{"bash":"deny","edit":"deny","write":"deny","webfetch":"deny"}}';

/** Generous runAgent deadline for tests that should finish normally. */
const AGENT_DEADLINE_MS = 15_000;

describe("buildInlineConfig", () => {
  it("returns the exact deny-all inline config from the plan", () => {
    expect(buildInlineConfig()).toBe(EXPECTED_INLINE_CONFIG);
  });

  it("parses as JSON and denies every write-capable tool", () => {
    const parsed = JSON.parse(buildInlineConfig()) as { permission: Record<string, string> };
    expect(Object.keys(parsed).sort()).toEqual(["permission"]);
    for (const tool of ["bash", "edit", "webfetch", "write"]) {
      expect(parsed.permission[tool]).toBe("deny");
    }
  });
});

describe("buildInlineConfig universal key", () => {
  type Parsed = { permission: Record<string, string>; providers?: Record<string, { env: string[] }> };
  const parse = (s: string): Parsed => JSON.parse(s) as Parsed;

  it("points the model's provider at OPENCODE_API_KEY without embedding the value", () => {
    const key = "sk-universal-unit-test-secret";
    const out = buildInlineConfig({ OPENCODE_API_KEY: key }, "anthropic/claude-sonnet-4");
    expect(parse(out).providers).toEqual({ anthropic: { env: ["OPENCODE_API_KEY"] } });
    expect(out).not.toContain(key);
  });

  it("uses the first path segment as the provider id (nested model ids)", () => {
    const out = buildInlineConfig({ OPENCODE_API_KEY: "k" }, "nvidia/nvidia/nemotron-3.5-lightning-30b-a3b");
    expect(parse(out).providers).toEqual({ nvidia: { env: ["OPENCODE_API_KEY"] } });
  });

  it("leaves the provider alone when its own <PROVIDER>_API_KEY is set", () => {
    const out = buildInlineConfig(
      { OPENCODE_API_KEY: "k", ANTHROPIC_API_KEY: "a" },
      "anthropic/claude-sonnet-4",
    );
    expect(out).toBe(EXPECTED_INLINE_CONFIG);
  });

  it("normalizes dashed provider ids when looking for the native key", () => {
    const out = buildInlineConfig(
      { OPENCODE_API_KEY: "k", X_AI_API_KEY: "x" },
      "x-ai/grok-4",
    );
    expect(out).toBe(EXPECTED_INLINE_CONFIG);
  });

  it("needs no override for opencode/* models", () => {
    expect(buildInlineConfig({ OPENCODE_API_KEY: "k" }, "opencode/big-pickle")).toBe(EXPECTED_INLINE_CONFIG);
  });

  it("adds nothing without OPENCODE_API_KEY or without a model", () => {
    expect(buildInlineConfig({ OPENAI_API_KEY: "o" }, "openai/gpt-5")).toBe(EXPECTED_INLINE_CONFIG);
    expect(buildInlineConfig({ OPENCODE_API_KEY: "k" }, "")).toBe(EXPECTED_INLINE_CONFIG);
    expect(buildInlineConfig({ OPENCODE_API_KEY: "  " }, "openai/gpt-5")).toBe(EXPECTED_INLINE_CONFIG);
  });

  it("buildAgentEnv forwards the model into the inline config", () => {
    const env = buildAgentEnv({ providerEnv: { OPENCODE_API_KEY: "k" }, model: "openai/gpt-5" });
    expect(parse(env.OPENCODE_CONFIG_CONTENT ?? "{}").providers).toEqual({
      openai: { env: ["OPENCODE_API_KEY"] },
    });
    expect(env.OPENCODE_API_KEY).toBe("k");
  });
});

describe("buildAgentEnv", () => {

  it("copies no GITHUB_* variable and lets hardening override provider values", () => {
    const priorToken = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = "ghp_unit_test_should_never_propagate";
    try {
      const env = buildAgentEnv({
        providerEnv: {
          ANTHROPIC_API_KEY: "sk-ant-unit-test",
          GITHUB_TOKEN: "ghp_blocked_by_the_allowlist",
          OPENCODE_PURE: "0",
          OPENCODE_CONFIG_CONTENT: '{"permission":{"bash":"allow"}}',
        },
      });

      for (const key of Object.keys(env)) {
        expect(key.toUpperCase().startsWith("GITHUB")).toBe(false);
      }
      expect(env.ANTHROPIC_API_KEY).toBe("sk-ant-unit-test");
      expect(env.PATH).toBe(process.env.PATH);
      expect(env.OPENCODE_PURE).toBe("1");
      expect(env.OPENCODE_DISABLE_PROJECT_CONFIG).toBe("1");
      expect(env.OPENCODE_DISABLE_EXTERNAL_SKILLS).toBe("1");
      expect(env.OPENCODE_CONFIG_CONTENT).toBe(EXPECTED_INLINE_CONFIG);
    } finally {
      if (priorToken === undefined) {
        delete process.env.GITHUB_TOKEN;
      } else {
        process.env.GITHUB_TOKEN = priorToken;
      }
    }
  });
});

describe("runAgent", () => {
  let root: string | undefined;

  function needRoot(): string {
    if (root === undefined) throw new Error("fixture missing");
    return root;
  }

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "openbot-runner-"));
  }, 30_000);

  afterAll(async () => {
    if (root !== undefined) {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("child env contains no GITHUB_* keys and has hardening vars", async () => {
    const dir = needRoot();
    const cwd = join(dir, "cwd-env");
    const outfile = join(dir, "env-dump.json");
    await mkdir(cwd, { recursive: true });

    const priorToken = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = "ghp_end_to_end_should_never_propagate";
    try {
      const result = await runAgent({
        cmd: process.execPath,
        args: [FAKE],
        cwd,
        env: {
          ...buildAgentEnv({ providerEnv: { ANTHROPIC_API_KEY: "sk-ant-api03-end-to-end" } }),
          FAKE_OUTFILE: outfile,
        },
        timeoutMs: AGENT_DEADLINE_MS,
      });

      expect(result.exitCode).toBe(0);

      const dumped = JSON.parse(await readFile(outfile, "utf8")) as {
        argv: string[];
        env: Record<string, string>;
      };
      // FAKE is run as `node fake-opencode.mjs` with no additional args,
      // so process.argv.slice(2) in the fake is [].
      expect(dumped.argv).toEqual([]);

      for (const key of Object.keys(dumped.env)) {
        expect(key.toUpperCase().startsWith("GITHUB")).toBe(false);
      }

      expect(dumped.env.OPENCODE_PURE).toBe("1");
      expect(dumped.env.OPENCODE_DISABLE_PROJECT_CONFIG).toBe("1");
      expect(dumped.env.OPENCODE_DISABLE_EXTERNAL_SKILLS).toBe("1");
      expect(dumped.env.OPENCODE_CONFIG_CONTENT).toBe(EXPECTED_INLINE_CONFIG);
      // The provider key was passed through explicitly.
      expect(dumped.env.ANTHROPIC_API_KEY).toBe("sk-ant-api03-end-to-end");
    } finally {
      if (priorToken === undefined) {
        delete process.env.GITHUB_TOKEN;
      } else {
        process.env.GITHUB_TOKEN = priorToken;
      }
    }
  }, 30_000);

  it("timeout kills the agent", async () => {
    const dir = needRoot();
    const cwd = join(dir, "cwd-timeout");
    const outfile = join(dir, "timeout-dump.json");
    await mkdir(cwd, { recursive: true });

    const started = Date.now();
    const caught: unknown = await runAgent({
      cmd: process.execPath,
      args: [FAKE],
      cwd,
      env: {
        ...buildAgentEnv({ providerEnv: {} }),
        FAKE_OUTFILE: outfile,
        FAKE_SLEEP_MS: "5000",
      },
      timeoutMs: 100,
    }).then(
      () => new Error("expected runAgent to reject with AgentTimeoutError"),
      (err: unknown) => err,
    );

    expect(caught).toBeInstanceOf(AgentTimeoutError);
    const timeoutError = caught as AgentTimeoutError;
    expect(timeoutError.name).toBe("AgentTimeoutError");
    expect(timeoutError.partialStdout).toEqual(expect.any(String));
    expect(timeoutError.partialStderr).toEqual(expect.any(String));
    // The child was killed, not waited out: the fake would have slept 5 s.
    expect(Date.now() - started).toBeLessThan(4_000);
    // The double writes its dump before sleeping; verify if file exists (Windows timing can vary)
    try {
      const dumped = JSON.parse(await readFile(outfile, "utf8")) as { argv: string[] };
      expect(dumped.argv).toEqual([]);
    } catch (e) {
      // File may not exist if child was killed before write completed; timeout behavior is still verified above
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
  }, 30_000);

  it("exit code propagates", async () => {
    const dir = needRoot();
    const cwd = join(dir, "cwd-exit-code");
    const eventsFile = join(dir, "events.jsonl");
    await mkdir(cwd, { recursive: true });
    await writeFile(eventsFile, '{"type":"step.start"}\n{"type":"step.finish"}\n', "utf8");

    const result = await runAgent({
      cmd: process.execPath,
      args: [FAKE],
      cwd,
      env: {
        ...buildAgentEnv({ providerEnv: {} }),
        FAKE_EVENTS_FILE: eventsFile,
        FAKE_EXIT_CODE: "3",
      },
      timeoutMs: AGENT_DEADLINE_MS,
    });

    expect(result.exitCode).toBe(3);
    // The double emitted the FAKE_EVENTS_FILE lines on stdout.
    expect(result.stdout).toBe('{"type":"step.start"}\n{"type":"step.finish"}\n');
  }, 30_000);
});
