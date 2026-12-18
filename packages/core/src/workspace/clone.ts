import { execFile } from "node:child_process";
import type { ExecFileException } from "node:child_process";
import { lstat, mkdir, readdir, unlink } from "node:fs/promises";
import type { Dirent } from "node:fs";
import { join } from "node:path";

import { makeLogger } from "../log.js";

const log = makeLogger("workspace");

/**
 * Workspace preparation for agent runs.
 *
 * Security invariants (P1 plan, Global Constraints):
 * - The workspace is built from the BASE repo only: `git init` in `destDir`,
 *   then a shallow fetch of `refs/pull/<pullNumber>/head` from `repoUrl`.
 *   The fork repo is never cloned; the PR head ref is the only thing fetched.
 * - The checked-out SHA is verified against the pinned `headSha` before the
 *   workspace is handed over; any mismatch aborts with "head SHA mismatch".
 * - Every symlink is stripped from the workspace before the agent runs, so a
 *   PR cannot smuggle paths outside the workspace into the agent's view.
 * - GitHub credentials travel ONLY as a `http.extraHeader` `-c` argument for
 *   the fetch — never through the agent's (allowlisted) environment, never
 *   inside a URL, and they are redacted from any surfaced git error.
 * - All git invocations use `execFile` with argument arrays — no shell string
 *   concatenation — so repo URLs, refs, and header values can never inject
 *   shell syntax.
 */

const GIT = "git";

/** Generous cap for the small stdout git produces during these commands. */
const MAX_GIT_STDOUT_BYTES = 4 * 1024 * 1024;

/** Marker used wherever a secret would otherwise appear in an error. */
const REDACTED = "[REDACTED]";

/** Options for {@link prepareWorkspace}. */
export interface PrepareWorkspaceOptions {
  /**
   * Base repo URL (HTTPS remote in production). NEVER a fork URL: the PR head
   * ref is fetched from the base repo, which is the only remote consulted.
   */
  repoUrl: string;
  /** PR number; the workspace fetches `refs/pull/<pullNumber>/head`. */
  pullNumber: number;
  /** Pinned PR head SHA; verified against the checked-out SHA. */
  headSha: string;
  /** Directory to create and populate with the checked-out workspace. */
  destDir: string;
  /**
   * Pre-encoded HTTP basic credential, i.e. `base64("user:token")`, forwarded
   * as `-c http.extraHeader=Authorization: Basic <authHeaderValue>` for the
   * fetch only (needed for private repos). Never placed in the environment
   * and never embedded in the remote URL.
   */
  authHeaderValue?: string;
}

/**
 * Prepare a hardened workspace for an agent run:
 *
 * 1. `git init` in `destDir` (created if missing; idempotent),
 * 2. `git remote add origin <repoUrl>` (base repo only),
 * 3. shallow fetch of `refs/pull/<pullNumber>/head` from origin — with the
 *    `-c http.extraHeader=...` argument ONLY when `authHeaderValue` is given,
 * 4. `git checkout --detach FETCH_HEAD`,
 * 5. verify `git rev-parse HEAD` equals the pinned `headSha` — otherwise
 *    throw `Error("head SHA mismatch")`,
 * 6. `stripSymlinks(destDir)` so no symlink survives into the agent's view.
 *
 * Rejects if `pullNumber` is not a positive integer, or if `authHeaderValue`
 * contains newline characters (HTTP header injection).
 */
export async function prepareWorkspace(opts: PrepareWorkspaceOptions): Promise<void> {
  const { repoUrl, pullNumber, headSha, destDir } = opts;
  const authHeaderValue = opts.authHeaderValue;

  if (!Number.isInteger(pullNumber) || pullNumber <= 0) {
    throw new Error("pullNumber must be a positive integer");
  }
  if (authHeaderValue !== undefined && /[\r\n]/.test(authHeaderValue)) {
    throw new Error("authHeaderValue must not contain newline characters");
  }

  const pullRef = `refs/pull/${pullNumber}/head`;
  const authHeader =
    authHeaderValue !== undefined && authHeaderValue.length > 0 ? authHeaderValue : undefined;

  // The header value (and the bare credential inside it) must never leak into
  // error messages or logs, so both forms are tracked for redaction.
  const authSecrets: readonly string[] =
    authHeader === undefined ? [] : [`Authorization: Basic ${authHeader}`, authHeader];

  // The `-c http.extraHeader=...` pair is argv, and it is only ever pushed
  // for the fetch command — never for any other git invocation.
  const fetchArgs: string[] = [];
  if (authHeader !== undefined) {
    fetchArgs.push("-c", `http.extraHeader=Authorization: Basic ${authHeader}`);
  }
  fetchArgs.push("fetch", "--depth", "1", "origin", pullRef);

  await mkdir(destDir, { recursive: true });

  // 1) Fresh (or reusable) repository in destDir; `git init` is idempotent.
  await runGit(["init"], { cwd: destDir });

  // 2) Point `origin` at the BASE repo only — never a fork. A previous origin
  //    (retry into the same destDir) is dropped first so this is idempotent.
  //    The `--` separator keeps a hostile repoUrl from being parsed as an
  //    option rather than a URL.
  await tryRunGit(["remote", "remove", "origin"], { cwd: destDir });
  await runGit(["remote", "add", "origin", "--", repoUrl], { cwd: destDir });

  // 3) Shallow fetch of the PR head ref from the base repo. Every value is an
  //    argv item (execFile, no shell): repoUrl, the ref, and the auth header
  //    can never be interpreted by a shell.
  await runGit(fetchArgs, { cwd: destDir, secrets: authSecrets });

  // 4) Detach at FETCH_HEAD, the tip of refs/pull/<pullNumber>/head.
  await runGit(["checkout", "--detach", "FETCH_HEAD"], { cwd: destDir });

  // 5) Pin verification: refuse to proceed unless the checked-out SHA equals
  //    the pinned PR head SHA exactly (modulo git's trailing newline).
  const actualHead = (await runGit(["rev-parse", "HEAD"], { cwd: destDir })).trim();
  if (actualHead !== headSha) {
    log.warn({ destDir, expected: headSha, actual: actualHead }, "head SHA mismatch");
    throw new Error("head SHA mismatch");
  }

  // 6) No symlink may survive into the environment the agent will run in.
  await stripSymlinks(destDir);

  log.info({ destDir, pullNumber, headSha }, "workspace prepared at pinned head SHA");
}

/**
 * Walk the tree rooted at `dir` and unlink every symlink found.
 *
 * Each entry is judged with `lstat` — never `stat` and never by following it:
 * a symlink (or Windows junction) is removed as itself, and symlinked
 * directories are never traversed, so nothing hidden behind them is reached.
 * Regular files and real directories are left untouched. A missing `dir` is
 * treated as "nothing to strip" (idempotent), as are entries that vanish
 * between listing and unlinking.
 */
export async function stripSymlinks(dir: string): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (isENOENT(err)) return; // nothing to strip
    throw err;
  }

  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    // lstat (not stat): the link's own identity decides, never its target.
    const stats = await lstat(fullPath).catch((err: unknown) => {
      if (isENOENT(err)) return null; // vanished since readdir
      throw err;
    });
    if (stats === null) continue;

    if (stats.isSymbolicLink()) {
      await unlink(fullPath).catch((err: unknown) => {
        if (isENOENT(err)) return undefined; // vanished since lstat
        throw err;
      });
      continue;
    }
    if (stats.isDirectory()) {
      await stripSymlinks(fullPath);
    }
  }
}

// --- internals --------------------------------------------------------------

interface GitCallOptions {
  /** Working directory for the git invocation. */
  cwd: string;
  /** Substrings that must be redacted from any surfaced error. */
  secrets?: readonly string[];
}

/** True when `err` is a filesystem ENOENT. */
function isENOENT(err: unknown): boolean {
  return (err as NodeJS.ErrnoException).code === "ENOENT";
}

/** Replace every occurrence of each secret with `REDACTED`. */
function redactAll(text: string, secrets: readonly string[]): string {
  let redacted = text;
  for (const secret of secrets) {
    if (secret.length === 0) continue;
    redacted = redacted.split(secret).join(REDACTED);
  }
  return redacted;
}

/**
 * Rebuild a git error with every secret redacted. Node's execFile errors
 * embed the full command line (which may carry the auth header) in `message`,
 * `cmd`, and `stack`, and may carry captured stream output too — all of it is
 * scrubbed before the error escapes this module.
 */
function sanitizeGitError(error: ExecFileException, secrets: readonly string[]): Error {
  const sanitized = new Error(redactAll(error.message, secrets)) as Error & {
    cmd?: string;
    code?: string | number;
    killed?: boolean;
    signal?: NodeJS.Signals;
    stdout?: string;
    stderr?: string;
  };
  if (error.code !== undefined && error.code !== null) sanitized.code = error.code;
  if (error.killed !== undefined) sanitized.killed = error.killed;
  if (error.signal !== undefined && error.signal !== null) sanitized.signal = error.signal;
  if (typeof error.cmd === "string") sanitized.cmd = redactAll(error.cmd, secrets);
  if (typeof error.stack === "string") sanitized.stack = redactAll(error.stack, secrets);

  // execFile attaches captured streams to the error in some failure paths;
  // scrub them too when present (defensively typed, they may be absent).
  const streams = error as { stdout?: unknown; stderr?: unknown };
  if (typeof streams.stdout === "string") sanitized.stdout = redactAll(streams.stdout, secrets);
  if (typeof streams.stderr === "string") sanitized.stderr = redactAll(streams.stderr, secrets);
  return sanitized;
}

/**
 * Run git with an argument array (never a shell string) and resolve with its
 * stdout. No timeout is set here on purpose: the job-level runner owns the
 * run timeout and kills the whole workspace step.
 */
function runGit(args: readonly string[], callOpts: GitCallOptions): Promise<string> {
  const secrets = callOpts.secrets ?? [];
  return new Promise<string>((resolve, reject) => {
    execFile(
      GIT,
      args,
      { cwd: callOpts.cwd, encoding: "utf8", maxBuffer: MAX_GIT_STDOUT_BYTES, windowsHide: true },
      (error, stdout) => {
        if (error !== null) {
          reject(sanitizeGitError(error, secrets));
          return;
        }
        resolve(stdout);
      },
    );
  });
}

/** Best-effort git call whose failure is ignored (e.g. "no such remote"). */
async function tryRunGit(args: readonly string[], callOpts: GitCallOptions): Promise<void> {
  try {
    await runGit(args, callOpts);
  } catch {
    // Ignored by design; the command that actually matters surfaces its own
    // error if the repository is in a bad state.
  }
}
