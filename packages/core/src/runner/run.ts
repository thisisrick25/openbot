import { spawn } from "node:child_process";

import { makeLogger } from "../log.js";

const log = makeLogger("runner");

/**
 * Spawn and supervise one OpenCode agent run.
 *
 * Security invariants (P1 plan, Global Constraints):
 * - The `env` option is used VERBATIM as the child's entire environment —
 *   nothing from the parent environment is merged in here. Production callers
 *   must pass `buildAgentEnv(...)` output (allowlist only); this function
 *   never touches `process.env` itself.
 * - On timeout the child is killed with SIGKILL (TerminateProcess on
 *   Windows), the partial output captured so far is preserved on the thrown
 *   `AgentTimeoutError`, and the promise always settles — no orphaned child,
 *   no hung job.
 * - Child stdout/stderr NEVER leak into error messages: a timeout carries
 *   them only as the typed `partialStdout`/`partialStderr` fields, a spawn
 *   failure surfaces only an errno code, and a nonzero exit is not an error
 *   at all — the output is returned as plain values for the caller, which
 *   sanitizes before anything is posted. Child output is never logged either.
 * - All arguments travel as an argv array to `spawn` with `shell: false` —
 *   no shell interpolation ever happens.
 */

/** Raised when the agent exceeds its `timeoutMs` deadline and is killed. */
export class AgentTimeoutError extends Error {
  override readonly name: string = "AgentTimeoutError";

  /** The deadline that fired, in milliseconds. */
  readonly timeoutMs: number;

  /** Everything the child had written to stdout before it was killed. */
  readonly partialStdout: string;

  /** Everything the child had written to stderr before it was killed. */
  readonly partialStderr: string;

  constructor(args: { timeoutMs: number; partialStdout: string; partialStderr: string }) {
    // The message deliberately carries no child output — that travels only in
    // the typed fields above, where the caller controls its use (and can run
    // the sanitizer first).
    super(`agent exceeded its ${args.timeoutMs} ms timeout and was killed`);
    this.timeoutMs = args.timeoutMs;
    this.partialStdout = args.partialStdout;
    this.partialStderr = args.partialStderr;
  }
}

/** Options for {@link runAgent}. */
export interface RunAgentOptions {
  /** Executable to spawn (an absolute path in production). */
  cmd: string;
  /** Argument array passed to `cmd` verbatim (never shell-joined). */
  args: string[];
  /** Working directory for the child (the prepared workspace). */
  cwd: string;
  /**
   * The child's EXACT environment. Use `buildAgentEnv` output — allowlist
   * only. This module never falls back to `process.env`.
   */
  env: Record<string, string>;
  /** Hard kill deadline in milliseconds. */
  timeoutMs: number;
}

/** Result of a completed agent run; `exitCode` may be nonzero. */
export interface RunAgentResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/**
 * How long to wait for the OS to report the killed child's exit before the
 * promise force-settles with the partial output already captured. SIGKILL is
 * unblockable in practice; the grace only covers pathological cases such as
 * a grandchild keeping the stdio pipes open.
 */
const KILL_GRACE_MS = 5_000;

/**
 * setTimeout's hard ceiling — a timeout beyond it would wrap to ~1 ms and
 * fire immediately, so it is rejected up front instead.
 */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

/**
 * Run `cmd` with `args` in `cwd` under the exact `env`, capturing stdout and
 * stderr, until the child exits or `timeoutMs` elapses.
 *
 * Resolves with `{ exitCode, stdout, stderr }` when the child exits on its
 * own — a nonzero `exitCode` is a normal result, not a rejection. Rejects
 * with `AgentTimeoutError` when the deadline fires first (partial output
 * preserved on the error), and with a plain `Error` when the child cannot be
 * spawned at all (errno code only).
 */
export async function runAgent(opts: RunAgentOptions): Promise<RunAgentResult> {
  const timeoutMs = opts.timeoutMs;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new RangeError(
      `timeoutMs must be a finite number in (0, ${MAX_TIMEOUT_MS}], got ${String(timeoutMs)}`,
    );
  }

  return await new Promise<RunAgentResult>((resolve, reject) => {
    const child = spawn(opts.cmd, opts.args, {
      cwd: opts.cwd,
      env: opts.env,
      shell: false,
      windowsHide: true,
    });

    // stdin is a pipe by default; end it immediately so the child sees EOF
    // from its first read and can never block waiting for input from us.
    child.stdin.end();

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let spawnFailure: NodeJS.ErrnoException | null = null;
    let settled = false;

    let timeoutHandle: NodeJS.Timeout | null = setTimeout(onTimeout, timeoutMs);
    let graceHandle: NodeJS.Timeout | null = null;

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });

    child.on("error", (err: Error) => {
      if (settled || timedOut) {
        // After settling there is nothing to do; a kill racing the timeout
        // must not override the timeout outcome ('close' or the grace
        // watchdog settles that path).
        return;
      }
      const code = (err as NodeJS.ErrnoException).code;
      const reason = typeof code === "string" ? code : "UNKNOWN";
      // Rebuilt message: errno only — never any child stream content.
      const failure: NodeJS.ErrnoException = new Error(`agent failed to spawn (${reason})`);
      if (typeof code === "string") {
        failure.code = code;
      }
      spawnFailure = failure;
      log.error({ cmd: opts.cmd, reason }, "agent failed to spawn");
    });

    child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
      if (timedOut) {
        settleTimeout();
        return;
      }
      if (spawnFailure !== null) {
        const failure = spawnFailure;
        settle(() => reject(failure));
        return;
      }
      // `code` is null only for a signal death (never ours — the timeout path
      // returned above) or a failed spawn (handled above); -1 keeps the
      // `exitCode: number` contract total.
      const exitCode = code ?? -1;
      log.info({ cmd: opts.cmd, exitCode, signal }, "agent finished");
      settle(() => resolve({ exitCode, stdout, stderr }));
    });

    function onTimeout(): void {
      timeoutHandle = null;
      timedOut = true;
      log.warn({ cmd: opts.cmd, timeoutMs }, "agent timed out; killing child");
      killChild();
      // Guarantee settlement even if the OS never reports the exit: after the
      // grace period, kill once more and settle with the partial output.
      graceHandle = setTimeout(() => {
        graceHandle = null;
        killChild();
        settleTimeout();
      }, KILL_GRACE_MS);
    }

    function settleTimeout(): void {
      settle(() => {
        reject(new AgentTimeoutError({ timeoutMs, partialStdout: stdout, partialStderr: stderr }));
      });
    }

    function killChild(): void {
      try {
        child.kill("SIGKILL");
      } catch {
        // The child is already gone — nothing to do.
      }
    }

    function settle(fn: () => void): void {
      if (settled) {
        return;
      }
      settled = true;
      if (timeoutHandle !== null) {
        clearTimeout(timeoutHandle);
        timeoutHandle = null;
      }
      if (graceHandle !== null) {
        clearTimeout(graceHandle);
        graceHandle = null;
      }
      // Best-effort teardown so no handle outlives the settled promise.
      killChild();
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      fn();
    }
  });
}
