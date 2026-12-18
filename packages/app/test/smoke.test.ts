import { describe, expect, it } from "vitest";

// Imported through the workspace specifier to prove alias/resolution works.
import { OPENCODE_DEFAULT_VERSION } from "@openbot/core";

// The entry point (`src/index.ts`) now boots the service on import (reads
// required env, opens SQLite, binds a port), so it is deliberately NOT
// imported here. These assertions cover the pieces it wires together.
import { main } from "../src/createApp.js";
import { createServer } from "../src/server.js";

describe("@openbot/app smoke", () => {
  it("exposes the bootstrap and HTTP server factories wired by the entry point", () => {
    expect(typeof main).toBe("function");
    expect(typeof createServer).toBe("function");
  });

  it("resolves @openbot/core from the workspace", () => {
    expect(OPENCODE_DEFAULT_VERSION).toMatch(/^\d+\.\d+\.\d+/);
  });
});
