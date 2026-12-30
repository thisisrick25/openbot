import { describe, expect, it } from "vitest";

import { workflowRunUrl } from "../src/failure.js";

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
