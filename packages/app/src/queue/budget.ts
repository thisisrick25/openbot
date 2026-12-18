/**
 * UTC-day usage budgets on the `usage` table.
 *
 * Counters are keyed by `(day, install_id, repo)` where `day` is the UTC
 * calendar date (`YYYY-MM-DD`), so budgets roll over at UTC midnight — not
 * local midnight, and not a rolling 24-hour window.
 *
 * - Install cap (`installPerDay`, plan default 50): all runs of an install
 *   across every repo share one counter.
 * - Repo cap (`repoPerDay`, passed per check from the job's repo config
 *   `max_runs_per_day`, plan default 20): counted per (install, repo).
 *
 * {@link Budgets.record} upserts today's row (runs +1, token deltas added);
 * {@link Budgets.check} reads the counters and compares strictly below the
 * caps, so a cap of N allows exactly N recorded runs per day.
 */
import type { AgentResult } from "@openbot/core";
import type { Database, Statement } from "../store/db.js";

/** Optional token usage recorded with a run (same shape as `AgentResult["usage"]`). */
export type BudgetUsage = NonNullable<AgentResult["usage"]>;

/** Result of {@link Budgets.check}. */
export interface BudgetCheck {
  allowed: boolean;
  installRuns: number;
  repoRuns: number;
}

/** Options for {@link Budgets}. */
export interface BudgetsOptions {
  /** Maximum recorded runs per install per UTC day (plan default: 50). */
  installPerDay: number;
  /** Clock injection for tests; defaults to the real clock. */
  now?: () => Date;
}

export class Budgets {
  private readonly installPerDay: number;
  private readonly now: () => Date;

  private readonly installRunsStmt: Statement<[string, number], { n: number }>;
  private readonly repoRunsStmt: Statement<[string, number, string], { n: number }>;
  private readonly upsertStmt: Statement<[string, number, string, number, number]>;

  constructor(db: Database, opts: BudgetsOptions) {
    if (!Number.isInteger(opts.installPerDay) || opts.installPerDay < 1) {
      throw new Error("Budgets: installPerDay must be a positive integer");
    }
    this.installPerDay = opts.installPerDay;
    this.now = opts.now ?? (() => new Date());

    // Statements fail fast here if the migrations (openDb) have not run.
    this.installRunsStmt = db.prepare<[string, number], { n: number }>(
      "SELECT COALESCE(SUM(runs), 0) AS n FROM usage WHERE day = ? AND install_id = ?",
    );
    this.repoRunsStmt = db.prepare<[string, number, string], { n: number }>(
      "SELECT COALESCE(SUM(runs), 0) AS n FROM usage WHERE day = ? AND install_id = ? AND repo = ?",
    );
    this.upsertStmt = db.prepare<[string, number, string, number, number]>(
      `INSERT INTO usage (day, install_id, repo, runs, tokens_in, tokens_out)
       VALUES (?, ?, ?, 1, ?, ?)
       ON CONFLICT (day, install_id, repo) DO UPDATE SET
         runs = runs + 1,
         tokens_in = tokens_in + excluded.tokens_in,
         tokens_out = tokens_out + excluded.tokens_out`,
    );
  }

  /** Today's UTC calendar date, e.g. `2026-12-17`. */
  private currentDay(): string {
    return this.now().toISOString().slice(0, 10);
  }

  /**
   * Count today's recorded runs for the install (across all its repos) and
   * for the (install, repo) pair, and decide whether one more run fits under
   * the caps. `repoPerDay` comes from the job's repo config
   * `max_runs_per_day`.
   */
  check(installId: number, repo: string, repoPerDay: number): BudgetCheck {
    if (!Number.isInteger(repoPerDay) || repoPerDay < 0) {
      throw new Error("Budgets: repoPerDay must be a non-negative integer");
    }
    const day = this.currentDay();
    const installRuns = this.installRunsStmt.get(day, installId)?.n ?? 0;
    const repoRuns = this.repoRunsStmt.get(day, installId, repo)?.n ?? 0;
    return {
      allowed: installRuns < this.installPerDay && repoRuns < repoPerDay,
      installRuns,
      repoRuns,
    };
  }

  /**
   * Record one run for today: upsert the `(day, install_id, repo)` row with
   * `runs + 1` and the given token deltas (`0` per field when no usage is
   * reported).
   */
  record(installId: number, repo: string, usage?: BudgetUsage): void {
    this.upsertStmt.run(
      this.currentDay(),
      installId,
      repo,
      usage?.inputTokens ?? 0,
      usage?.outputTokens ?? 0,
    );
  }
}
