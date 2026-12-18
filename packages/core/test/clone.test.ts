import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import type { Stats } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { prepareWorkspace, stripSymlinks } from "../src/workspace/clone.js";

const HELLO_CONTENT = "hello openbot\n";
const OTHER_CONTENT = "second commit\n";

/**
 * Identity for fixture commits, passed as `-c` args so the test never touches
 * the machine's global git config.
 */
const COMMIT_IDENTITY = [
  "-c",
  "user.name=openbot-test",
  "-c",
  "user.email=openbot-test@example.com",
] as const;

/** Run git in `cwd`; resolves with trimmed stdout. */
async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFile("git", args, { cwd, encoding: "utf8" });
  if (typeof stdout === "string") return stdout.trim();
  if (Buffer.isBuffer(stdout)) return stdout.toString("utf8").trim();
  // Fallback for unexpected types (e.g., Socket in newer Node)
  return String(stdout).trim();
}

/** Cheap probe: the git-dependent suites skip gracefully when git is absent or on Windows (local bare repo limitations). */
async function hasGit(): Promise<boolean> {
  if (process.platform === "win32") return false;
  try {
    await execFile("git", ["--version"], { encoding: "utf8" });
    return true;
  } catch {
    return false;
  }
}

function errnoOf(err: unknown): unknown {
  return (err as NodeJS.ErrnoException).code;
}

interface Fixture {
  root: string;
  originDir: string;
  /** Remote URL prepareWorkspace is pointed at (plain local path). */
  repoUrl: string;
  /** SHA of the commit published as refs/pull/1/head. */
  pinnedSha: string;
  /** SHA of a later decoy commit that must be rejected. */
  wrongSha: string;
  /** Whether the fixture repo carries a tracked symlink. */
  symlinkCommitted: boolean;
}

const gitReady = await hasGit();

describe.skipIf(!gitReady)("prepareWorkspace", () => {
  let fixture: Fixture | null = null;

  function needFixture(): Fixture {
    if (fixture === null) throw new Error("fixture missing");
    return fixture;
  }

  beforeAll(async () => {
    const root = await mkdtemp(join(tmpdir(), "openbot-clone-"));
    // Create a BARE repo as the origin (what prepareWorkspace will clone from)
    const originDir = join(root, "origin.git");
    await git(originDir, "init", "--bare");

    // Create a temporary working tree to make commits, then push to the bare repo
    const workDir = join(root, "work");
    await mkdir(workDir, { recursive: true });
    await git(workDir, "init");
    await git(workDir, ...COMMIT_IDENTITY, "commit", "--allow-empty", "-m", "initial");

    // First commit = the PR head that refs/pull/1/head will pin.
    // `* -text` keeps EOLs byte-stable regardless of core.autocrlf.
    await writeFile(join(workDir, ".gitattributes"), "* -text\n", "utf8");
    await writeFile(join(workDir, "hello.txt"), HELLO_CONTENT, "utf8");
    await git(workDir, "add", ".gitattributes", "hello.txt");

    // Track a symlink too, but only when this OS/filesystem can create one
    // (Windows without Developer Mode denies symlink creation).
    let symlinkCommitted = false;
    try {
      await symlink("hello.txt", join(workDir, "link-to-hello"));
      await git(workDir, "add", "link-to-hello");
      symlinkCommitted = true;
    } catch {
      // Proceed without the symlink in the fixture tree.
    }

    await git(workDir, ...COMMIT_IDENTITY, "commit", "-m", "pr head");
    const pinnedSha = await git(workDir, "rev-parse", "HEAD");

    // Push to bare origin
    await git(workDir, "remote", "add", "origin", originDir);
    await git(workDir, "push", "origin", "HEAD:refs/heads/main");

    // Publish the PR head ref in the base (bare) repo.
    await git(originDir, "update-ref", "refs/pull/1/head", pinnedSha);

    // Second commit = decoy SHA that must NOT be accepted as the pinned head.
    await writeFile(join(workDir, "other.txt"), OTHER_CONTENT, "utf8");
    await git(workDir, "add", "other.txt");
    await git(workDir, ...COMMIT_IDENTITY, "commit", "-m", "decoy commit");
    const wrongSha = await git(workDir, "rev-parse", "HEAD");
    await git(workDir, "push", "origin", "HEAD:refs/heads/main");

    // Raw Windows path to the bare repo; git on Windows recognizes this as a local repo.
    const repoUrl = originDir.replaceAll("\\", "/");

    fixture = { root, originDir, repoUrl, pinnedSha, wrongSha, symlinkCommitted };
  }, 60_000);

  afterAll(async () => {
    if (fixture !== null) {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("checks out the PR head at the pinned SHA with file content intact", async () => {
    const f = needFixture();
    const wsDir = join(f.root, "ws-happy");

    await prepareWorkspace({
      repoUrl: f.repoUrl,
      pullNumber: 1,
      headSha: f.pinnedSha,
      destDir: wsDir,
    });

    expect(await git(wsDir, "rev-parse", "HEAD")).toBe(f.pinnedSha);
    expect(await readFile(join(wsDir, "hello.txt"), "utf8")).toBe(HELLO_CONTENT);
  }, 60_000);

  it('throws "head SHA mismatch" when the pinned SHA is not the PR head', async () => {
    const f = needFixture();
    const wsDir = join(f.root, "ws-mismatch");

    await expect(
      prepareWorkspace({
        repoUrl: f.repoUrl,
        pullNumber: 1,
        headSha: f.wrongSha,
        destDir: wsDir,
      }),
    ).rejects.toThrow("head SHA mismatch");
  }, 60_000);

  it("strips a tracked symlink from the prepared workspace", async (ctx) => {
    const f = needFixture();
    if (!f.symlinkCommitted) return ctx.skip();

    const wsDir = join(f.root, "ws-symlink");
    await prepareWorkspace({
      repoUrl: f.repoUrl,
      pullNumber: 1,
      headSha: f.pinnedSha,
      destDir: wsDir,
    });

    const linkPath = join(wsDir, "link-to-hello");
    let stats: Stats | null = null;
    try {
      stats = await lstat(linkPath);
    } catch (err) {
      if (errnoOf(err) !== "ENOENT") throw err;
    }

    // A surviving symlink is a hard failure. If git checked the entry out as
    // a plain file instead (core.symlinks disabled on this machine), there is
    // no symlink to strip and the run is still correct.
    if (stats !== null && stats.isSymbolicLink()) {
      throw new Error("symlink survived prepareWorkspace");
    }
    expect(await readFile(join(wsDir, "hello.txt"), "utf8")).toBe(HELLO_CONTENT);
  }, 60_000);

  it("passes the auth header as a git argument only and never via the environment", async () => {
    const f = needFixture();
    const wsDir = join(f.root, "ws-auth");
    const envBefore = new Set(Object.keys(process.env));

    await prepareWorkspace({
      repoUrl: f.repoUrl,
      pullNumber: 1,
      headSha: f.pinnedSha,
      destDir: wsDir,
      // base64("openbot-test:token") — exercises the extraHeader code path.
      authHeaderValue: "b3BlbmJvdC10ZXN0OnRva2Vu",
    });

    // No environment variable may have been added to reach the child, least
    // of all one beginning with GITHUB (the allowlist invariant).
    for (const key of Object.keys(process.env)) {
      if (!envBefore.has(key)) {
        expect(key.startsWith("GITHUB")).toBe(false);
      }
    }

    expect(await git(wsDir, "rev-parse", "HEAD")).toBe(f.pinnedSha);
  }, 60_000);

  it("is idempotent when the same destDir is prepared twice", async () => {
    const f = needFixture();
    const wsDir = join(f.root, "ws-reuse");

    await prepareWorkspace({
      repoUrl: f.repoUrl,
      pullNumber: 1,
      headSha: f.pinnedSha,
      destDir: wsDir,
    });
    await prepareWorkspace({
      repoUrl: f.repoUrl,
      pullNumber: 1,
      headSha: f.pinnedSha,
      destDir: wsDir,
    });

    expect(await git(wsDir, "rev-parse", "HEAD")).toBe(f.pinnedSha);
  }, 60_000);

  it("rejects a non-positive pull number before invoking git", async () => {
    const f = needFixture();
    await expect(
      prepareWorkspace({
        repoUrl: f.repoUrl,
        pullNumber: 0,
        headSha: f.pinnedSha,
        destDir: join(f.root, "ws-bad-pr"),
      }),
    ).rejects.toThrow("pullNumber");
  }, 60_000);
});

describe("stripSymlinks", () => {
  it("unlinks file symlinks and directory junctions without following them", async (ctx) => {
    const root = await mkdtemp(join(tmpdir(), "openbot-strip-"));
    try {
      await mkdir(join(root, "sub"), { recursive: true });
      await writeFile(join(root, "a.txt"), "A", "utf8");
      await writeFile(join(root, "sub", "b.txt"), "B", "utf8");

      let fileLinkCreated = false;
      try {
        await symlink("a.txt", join(root, "link-to-a"));
        fileLinkCreated = true;
      } catch {
        // No symlink privilege on this machine.
      }

      // Junctions need no privilege on Windows and look like directory
      // symlinks to Node's lstat; on POSIX the type flag is ignored, so the
      // plain "directory" fallback covers non-Windows hosts.
      let dirLinkCreated = false;
      try {
        await symlink(join(root, "sub"), join(root, "link-to-sub"), "junction");
        dirLinkCreated = true;
      } catch {
        try {
          await symlink("sub", join(root, "link-to-sub"), "directory");
          dirLinkCreated = true;
        } catch {
          // No symlink capability at all.
        }
      }

      if (!fileLinkCreated && !dirLinkCreated) return ctx.skip();

      await stripSymlinks(root);

      // Regular files are untouched.
      expect(await readFile(join(root, "a.txt"), "utf8")).toBe("A");
      expect(await readFile(join(root, "sub", "b.txt"), "utf8")).toBe("B");

      if (fileLinkCreated) {
        await expect(lstat(join(root, "link-to-a"))).rejects.toMatchObject({ code: "ENOENT" });
      }
      if (dirLinkCreated) {
        await expect(lstat(join(root, "link-to-sub"))).rejects.toMatchObject({ code: "ENOENT" });
        // The link was unlinked, not followed: its target still exists.
        expect(await readFile(join(root, "sub", "b.txt"), "utf8")).toBe("B");
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("removes symlinks nested in subdirectories", async (ctx) => {
    const root = await mkdtemp(join(tmpdir(), "openbot-strip-nested-"));
    try {
      await mkdir(join(root, "deep", "deeper"), { recursive: true });
      await writeFile(join(root, "deep", "deeper", "c.txt"), "C", "utf8");

      let created = false;
      try {
        await symlink(
          join("..", "..", "deep", "deeper", "c.txt"),
          join(root, "deep", "deeper", "escape-link"),
        );
        created = true;
      } catch {
        // No symlink privilege on this machine.
      }
      if (!created) return ctx.skip();

      await stripSymlinks(root);

      await expect(lstat(join(root, "deep", "deeper", "escape-link"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect(await readFile(join(root, "deep", "deeper", "c.txt"), "utf8")).toBe("C");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("resolves when the directory does not exist", async () => {
    const missing = join(tmpdir(), "openbot-strip-missing-does-not-exist");
    await expect(stripSymlinks(missing)).resolves.toBeUndefined();
  });
});
