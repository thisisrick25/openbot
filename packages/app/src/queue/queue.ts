/**
 * SQLite-persisted job queue with per-install concurrency.
 *
 * Jobs are rows of the `jobs` table (see {@link JobRecord}); enqueueing
 * inserts a `pending` row and immediately tries to start work. {@link JobQueue.pump}
 * claims — atomically and in FIFO order (oldest `created_at`, ties broken by
 * `id`) — the oldest pending job per install while that install's `running`
 * count is below its cap, so one busy install never blocks another install
 * and no install ever exceeds its own concurrency.
 *
 * The claim (`pending` → `running`, with `started_at` stamped) happens inside
 * a better-sqlite3 transaction together with the running-count check.
 * better-sqlite3 is synchronous and the queue is single-process, so a claim
 * cannot interleave with another claim; the async part (awaiting the caller's
 * `dispatch`) starts only after the transaction has committed.
 *
 * Crash recovery: a process that dies mid-run leaves `running` rows behind.
 * {@link JobQueue.recoverStuck} requeues those whose `started_at` is older
 * than the cutoff; boot should call it and then {@link JobQueue.pump} to
 * resume. Recovery deliberately only requeues — it never dispatches.
 *
 * Failures: a rejecting `dispatch` marks the job `failed` with the rejection
 * message (any thrown value, not just `Error`) and never propagates.
 */
import type { Database, JobRecord, Statement } from "../store/db.js";

/** Options for {@link JobQueue}. */
export interface JobQueueOptions {
  /**
   * Runs one claimed job. Resolve → the row becomes `done`; reject or throw
   * → the row becomes `failed` with the rejection message stored in `error`.
   */
  dispatch: (job: JobRecord) => Promise<void>;
  /**
   * Maximum number of simultaneously `running` jobs per install. Defaults to
   * 1 (the plan's per-install queue concurrency default).
   */
  concurrencyPerInstall?: number;
}

function nowIso(): string {
  return new Date().toISOString();
}

/** Human-readable message for any thrown value, not just `Error`. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class JobQueue {
  private readonly db: Database;
  private readonly dispatch: (job: JobRecord) => Promise<void>;
  private readonly concurrencyPerInstall: number;

  private readonly insertStmt: Statement<[number, string, string, string, string]>;
  private readonly pendingInstallsStmt: Statement<[], { install_id: number; oldest: string }>;
  private readonly countRunningStmt: Statement<[number], { n: number }>;
  private readonly oldestPendingStmt: Statement<[number], { id: number }>;
  private readonly claimStmt: Statement<[string, number]>;
  private readonly getByIdStmt: Statement<[number], JobRecord>;
  private readonly finishStmt: Statement<[string, number]>;
  private readonly failStmt: Statement<[string, string, number]>;
  private readonly pendingCountStmt: Statement<[], { n: number }>;
  private readonly recoverStmt: Statement<[string]>;

  constructor(db: Database, opts: JobQueueOptions) {
    const cap = opts.concurrencyPerInstall ?? 1;
    if (!Number.isInteger(cap) || cap < 1) {
      throw new Error("JobQueue: concurrencyPerInstall must be a positive integer");
    }
    this.db = db;
    this.dispatch = opts.dispatch;
    this.concurrencyPerInstall = cap;

    // Statements fail fast here if the migrations (openDb) have not run.
    this.insertStmt = db.prepare<[number, string, string, string, string]>(
      "INSERT INTO jobs (install_id, repo, type, status, payload_json, created_at) VALUES (?, ?, ?, 'pending', ?, ?)",
    );
    this.pendingInstallsStmt = db.prepare<[], { install_id: number; oldest: string }>(
      `SELECT install_id, MIN(created_at) AS oldest
       FROM jobs
       WHERE status = 'pending'
       GROUP BY install_id
       ORDER BY oldest ASC, install_id ASC`,
    );
    this.countRunningStmt = db.prepare<[number], { n: number }>(
      "SELECT COUNT(*) AS n FROM jobs WHERE install_id = ? AND status = 'running'",
    );
    this.oldestPendingStmt = db.prepare<[number], { id: number }>(
      "SELECT id FROM jobs WHERE install_id = ? AND status = 'pending' ORDER BY created_at ASC, id ASC LIMIT 1",
    );
    this.claimStmt = db.prepare<[string, number]>(
      "UPDATE jobs SET status = 'running', started_at = ? WHERE id = ? AND status = 'pending'",
    );
    this.getByIdStmt = db.prepare<[number], JobRecord>(
      "SELECT id, install_id, repo, type, status, payload_json, result_json, error, created_at, started_at, finished_at FROM jobs WHERE id = ?",
    );
    this.finishStmt = db.prepare<[string, number]>(
      "UPDATE jobs SET status = 'done', finished_at = ? WHERE id = ?",
    );
    this.failStmt = db.prepare<[string, string, number]>(
      "UPDATE jobs SET status = 'failed', error = ?, finished_at = ? WHERE id = ?",
    );
    this.pendingCountStmt = db.prepare<[], { n: number }>(
      "SELECT COUNT(*) AS n FROM jobs WHERE status = 'pending'",
    );
    this.recoverStmt = db.prepare<[string]>(
      `UPDATE jobs
       SET status = 'pending', started_at = NULL
       WHERE status = 'running' AND (started_at IS NULL OR started_at <= ?)`,
    );
  }

  /**
   * Insert a `pending` job row and immediately try to start work (`pump`).
   * Returns the new job id. `created_at` is stamped here in UTC; the record
   * argument carries the job's business payload and identity only.
   */
  enqueue(record: Omit<JobRecord, "id" | "status" | "created_at">): number {
    const info = this.insertStmt.run(record.install_id, record.repo, record.type, record.payload_json, nowIso());
    const id = Number(info.lastInsertRowid);
    this.pump();
    return id;
  }

  /**
   * Requeue crash-orphaned jobs: every `running` row whose `started_at` is
   * older than `olderThanMs` (or missing) goes back to `pending` with its
   * `started_at` cleared. Pending, done, and failed rows are untouched.
   *
   * Recovery deliberately does NOT dispatch: boot calls this first and
   * {@link JobQueue.pump} right after, so recovered jobs land in a clean
   * pending state and are picked up under the per-install caps from there.
   */
  recoverStuck(olderThanMs: number): void {
    if (!Number.isFinite(olderThanMs) || olderThanMs < 0) {
      throw new Error("JobQueue: olderThanMs must be a non-negative finite number");
    }
    const cutoff = new Date(Date.now() - olderThanMs).toISOString();
    this.recoverStmt.run(cutoff);
  }

  /** Number of currently `pending` jobs across all installs. */
  pendingCount(): number {
    return this.pendingCountStmt.get()?.n ?? 0;
  }

  /**
   * Start as much work as the per-install caps allow, oldest jobs first.
   * Idempotent and cheap: call it after enqueue, after boot recovery, or
   * whenever capacity may have freed up (the dispatch wrapper calls it in
   * `finally`). A job is claimed at most once because the running-count check
   * and the `pending` → `running` update run inside one transaction.
   */
  pump(): void {
    const claimed: JobRecord[] = [];
    const claim = this.db.transaction(() => {
      for (const { install_id } of this.pendingInstallsStmt.all()) {
        let running = this.countRunningStmt.get(install_id)?.n ?? 0;
        while (running < this.concurrencyPerInstall) {
          const next = this.oldestPendingStmt.get(install_id);
          if (next === undefined) {
            break;
          }
          const claimInfo = this.claimStmt.run(nowIso(), next.id);
          if (claimInfo.changes === 0) {
            break; // defensive: the row is gone; never spin
          }
          running += 1;
          const row = this.getByIdStmt.get(next.id);
          if (row !== undefined) {
            claimed.push(row);
          }
        }
      }
    });
    claim();

    // Dispatch only after the transaction has committed; the wrapper below
    // owns the running → done/failed transition from here on.
    for (const job of claimed) {
      void this.runJob(job);
    }
  }

  /**
   * Await the caller's `dispatch`, then settle the row: resolve → `done`,
   * rejection → `failed` with the rejection message in `error`. Never throws;
   * the next `pump` runs in `finally` so a finished slot always frees the
   * next pending job of that install.
   */
  private async runJob(job: JobRecord): Promise<void> {
    try {
      await this.dispatch(job);
      this.finishStmt.run(nowIso(), job.id);
    } catch (error) {
      this.failStmt.run(errorMessage(error), nowIso(), job.id);
    } finally {
      this.pump();
    }
  }
}
