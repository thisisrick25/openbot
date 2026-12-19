import { describe, expect, it } from "vitest";

import { failureNotice, workflowRunUrl } from "../src/failure.js";

describe("failureNotice", () => {
  it("names the agent failure category and links the workflow run", () => {
    const body = failureNotice(
      new Error("agent exited with code 1 (model_unavailable)"),
      "https://github.com/acme/widget/actions/runs/42",
    );
    expect(body).toContain("model_unavailable");
    expect(body).toContain(".github/openbot.yml");
    expect(body).toContain("https://github.com/acme/widget/actions/runs/42");
  });

  it("never echoes a raw error message", () => {
    const secret = "nvapi-should-never-be-posted";
    const body = failureNotice(new Error(`clone failed for ${secret}`), undefined);
    expect(body).not.toContain(secret);
    expect(body).not.toContain("clone failed");
    expect(body).toContain("internal_error");
  });

  it("handles non-Error throwables", () => {
    expect(failureNotice("boom", undefined)).toContain("internal_error");
  });
});

describe("workflowRunUrl", () => {
  it("builds the run URL from the Actions environment", () => {
    expect(
      workflowRunUrl({
        GITHUB_SERVER_URL: "https://github.com",
        GITHUB_REPOSITORY: "acme/widget",
        GITHUB_RUN_ID: "42",
      }),
    ).toBe("https://github.com/acme/widget/actions/runs/42");
  });

  it("returns undefined when any part is missing", () => {
    expect(workflowRunUrl({ GITHUB_REPOSITORY: "acme/widget" })).toBeUndefined();
  });
});
