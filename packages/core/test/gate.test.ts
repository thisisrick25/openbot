import { describe, expect, it, vi } from "vitest";

import { checkWriteAccess } from "../src/gate.js";
import type { OctokitLike } from "../src/types.js";

const REPO = { owner: "acme", repo: "widgets" };

/** Shape of the one endpoint the gate is allowed to call. */
type PermissionEndpoint = (params: {
  owner: string;
  repo: string;
  username: string;
}) => Promise<unknown>;

/** Build a structural mock of the tiny Octokit surface the gate uses. */
function makeOctokit(endpoint: PermissionEndpoint): OctokitLike {
  return {
    repos: { getCollaboratorPermissionLevel: endpoint },
  } as unknown as OctokitLike;
}

function endpointWithPermission(permission: string): PermissionEndpoint {
  return () => Promise.resolve({ data: { permission } });
}

describe("checkWriteAccess", () => {
  it("allows admin", async () => {
    const octokit = makeOctokit(endpointWithPermission("admin"));
    await expect(checkWriteAccess(octokit, REPO, "alice")).resolves.toBe(true);
  });

  it("allows maintain", async () => {
    const octokit = makeOctokit(endpointWithPermission("maintain"));
    await expect(checkWriteAccess(octokit, REPO, "alice")).resolves.toBe(true);
  });

  it("allows write", async () => {
    const octokit = makeOctokit(endpointWithPermission("write"));
    await expect(checkWriteAccess(octokit, REPO, "alice")).resolves.toBe(true);
  });

  it("denies read", async () => {
    const octokit = makeOctokit(endpointWithPermission("read"));
    await expect(checkWriteAccess(octokit, REPO, "alice")).resolves.toBe(false);
  });

  it("denies triage", async () => {
    const octokit = makeOctokit(endpointWithPermission("triage"));
    await expect(checkWriteAccess(octokit, REPO, "alice")).resolves.toBe(false);
  });

  it("denies none", async () => {
    const octokit = makeOctokit(endpointWithPermission("none"));
    await expect(checkWriteAccess(octokit, REPO, "alice")).resolves.toBe(false);
  });

  it("denies (fail closed) when the API call rejects", async () => {
    const octokit = makeOctokit(() => Promise.reject(new Error("rate limited")));
    await expect(checkWriteAccess(octokit, REPO, "alice")).resolves.toBe(false);
  });

  it("denies (fail closed) when the endpoint throws synchronously", async () => {
    const octokit = makeOctokit(() => {
      throw new Error("network down");
    });
    await expect(checkWriteAccess(octokit, REPO, "alice")).resolves.toBe(false);
  });

  it("denies when the client lacks the endpoint method (malformed client)", async () => {
    const octokit = {} as unknown as OctokitLike;
    await expect(checkWriteAccess(octokit, REPO, "alice")).resolves.toBe(false);
  });

  it("denies when the permission payload is missing or malformed", async () => {
    const malformedPayloads: Array<Promise<unknown>> = [
      Promise.resolve(undefined), // no response body
      Promise.resolve({}), // no data field
      Promise.resolve({ data: undefined }),
      Promise.resolve({ data: {} }), // permission missing
      Promise.resolve({ data: { permission: 42 } }), // non-string permission
      Promise.resolve({ data: { permission: "ADMIN" } }), // wrong case → not exact known-good
      Promise.resolve({ data: { permission: "write " } }), // trailing space → not exact known-good
    ];

    for (const payload of malformedPayloads) {
      const octokit = makeOctokit(() => payload);
      await expect(checkWriteAccess(octokit, REPO, "alice")).resolves.toBe(false);
    }
  });

  it("denies a blank username without calling the API", async () => {
    const endpoint = vi.fn(() => Promise.resolve({ data: { permission: "admin" } }));
    const octokit = makeOctokit(endpoint);

    await expect(checkWriteAccess(octokit, REPO, "   ")).resolves.toBe(false);
    expect(endpoint).not.toHaveBeenCalled();
  });

  it("forwards owner, repo, and username to the permission endpoint", async () => {
    const endpoint = vi.fn(() => Promise.resolve({ data: { permission: "write" } }));
    const octokit = makeOctokit(endpoint);

    await expect(checkWriteAccess(octokit, REPO, "alice")).resolves.toBe(true);
    expect(endpoint).toHaveBeenCalledWith({
      owner: "acme",
      repo: "widgets",
      username: "alice",
    });
  });
});
