import { describe, expect, it } from "vitest";

import { collectProviderEnv, parseExtraEnvNames } from "../src/provider-env.js";

describe("collectProviderEnv", () => {
  it("forwards every non-empty *_API_KEY, including providers not known in advance", () => {
    const env = collectProviderEnv({
      NVIDIA_API_KEY: "nv",
      DEEPSEEK_API_KEY: "ds",
      OPENCODE_API_KEY: "oc",
      EMPTY_API_KEY: "  ",
      PATH: "/usr/bin",
      HOME: "/home/runner",
    });
    expect(env).toEqual({ NVIDIA_API_KEY: "nv", DEEPSEEK_API_KEY: "ds", OPENCODE_API_KEY: "oc" });
  });

  it("never forwards runner-namespaced variables, even ones ending in _API_KEY", () => {
    const env = collectProviderEnv({
      GITHUB_TOKEN: "ghs_x",
      GITHUB_API_KEY: "x",
      ACTIONS_RUNTIME_TOKEN: "y",
      RUNNER_API_KEY: "z",
      OPENBOT_EXTRA_ENV: "GITHUB_TOKEN, ACTIONS_RUNTIME_TOKEN",
    });
    expect(env).toEqual({});
  });

  it("forwards extra variable names listed in the env-vars input", () => {
    const env = collectProviderEnv({
      OPENBOT_EXTRA_ENV: "AWS_REGION, AWS_ACCESS_KEY_ID\nCLOUDFLARE_ACCOUNT_ID UNSET_VAR",
      AWS_REGION: "us-east-1",
      AWS_ACCESS_KEY_ID: "AKIA",
      CLOUDFLARE_ACCOUNT_ID: "cf",
      UNRELATED: "nope",
    });
    expect(env).toEqual({ AWS_REGION: "us-east-1", AWS_ACCESS_KEY_ID: "AKIA", CLOUDFLARE_ACCOUNT_ID: "cf" });
  });
});

describe("parseExtraEnvNames", () => {
  it("splits on commas and whitespace and drops invalid names", () => {
    expect(parseExtraEnvNames(" A_B, C\n\nD-E 9X  F ")).toEqual(["A_B", "C", "F"]);
    expect(parseExtraEnvNames(undefined)).toEqual([]);
  });
});
