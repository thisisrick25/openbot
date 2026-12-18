import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Budgets } from "../src/queue/budget.js";
import { JobQueue } from "../src/queue/queue.js";
import { openDb, type Database, type JobRecord } from "../src/store/db.js";

let dir: string;
let dbPath: string;

/** Dbs opened during the current test; afterEach closes them (Windows keeps files locked). */
const openDbs: Database[] = [];
function open(): Database {
  const db = openDb(dbPath);
  openDbs.push(db);
  return db;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "openbot-queue-"));
  dbPath = join(dir, "openbot.db");
});

afterEach(() => {
  for (const db of openDbs.splice(0)) {
    try {
      db.close();
    } catch {
      // already closed by the test itself
    }
  }
  rmSync(dir, { recursive: true, force: true });
});

/**
 * Let every pending microtask drain (dispatch → mark done/failed → pump →
 * next dispatch …). The queue's bookkeeping between dispatches is fully
 * synchronous, so one macrotask tick settles any finite chain.
 */
async function settle(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

/** Full enqueue payload: the queue's Omit type still carries nullable bookkeeping fields. */
function payload(
  installId: number,
  repo: string,
  type: string,
  mark: string,
): Omit<JobRecord, "id" | "status" | "created_at"> {
  return {
    install_id: installId,
    repo,
    type,
    payload_json: JSON.stringify({ mark }),
    result_json: null,
    error: null,
    started_at: null,
    finished_at: null,
  };
}

function jobStatuses(db: Database): string[] {
  return db
    .prepare<[], { status: string }>("SELECT status FROM jobs ORDER BY id")
    .all()
    .map((row) => row.status);
}

function runningCount(db: Database): number {
  return (
    db.prepare<[], { n: number }>("SELECT COUNT(*) AS n FROM jobs WHERE status = 'running'").get()
      ?.n ?? 0
  );
}

describe("JobQueue", () => {
  it("enqueue and dispatch in FIFO order", async () => {
    const db = open();
    const dispatched: string[] = [];
    const queue = new JobQueue(db, {
      dispatch: async (job) => {
        dispatched.push((JSON.parse(job.payload_json) as { mark: string }).mark);
      },
      // no concurrencyPerInstall: also pins the default cap of 1
    });
    for (const mark of ["first", "second", "third"]) {
      queue.enqueue(payload(1, "owner/repo", "review", mark));
    }
    await settle();

    expect(dispatched).toEqual(["first", "second", "third"]);
    expect(jobStatuses(db)).toEqual(["done", "done", "done"]);
  });

  it("respects per-install concurrency", async () => {
    const db = open();
    const release: Array<() => void> = [];
    let started = 0;
    const queue = new JobQueue(db, {
      dispatch: async () => {
        started += 1;
        await new Promise<void>((resolve) => release.push(resolve));
      },
      concurrencyPerInstall: 1,
    });

    queue.enqueue(payload(1, "owner/repo", "review", "a"));
    queue.enqueue(payload(1, "owner/repo", "review", "b"));
    await settle();

    expect(started).toBe(1); // only one job in flight while the first is running
    expect(queue.pendingCount()).toBe(1);
    expect(runningCount(db)).toBe(1);

    release[0]?.();
    await settle();

    expect(started).toBe(2); // the freed slot starts the second job
    expect(jobStatuses(db)).toEqual(["done", "running"]);
  });

  it("different installs run in parallel", async () => {
    const db = open();
    const release: Array<() => void> = [];
    const started: number[] = [];
    const queue = new JobQueue(db, {
      dispatch: async (job) => {
        started.push(job.install_id);
        await new Promise<void>((resolve) => release.push(resolve));
      },
      concurrencyPerInstall: 1,
    });

    queue.enqueue(payload(1, "owner/repo-a", "review", "a1"));
    queue.enqueue(payload(2, "owner/repo-b", "review", "b1"));
    await settle();

    expect(started).toHaveLength(2);
    expect(new Set(started)).toEqual(new Set([1, 2]));
    expect(runningCount(db)).toBe(2); // both in flight at once despite the cap of 1 each

    for (const resolve of release) {
      resolve();
    }
    await settle();

    expect(jobStatuses(db)).toEqual(["done", "done"]);
  });

  it("pendingCount counts only pending jobs", async () => {
    const db = open();
    const release: Array<() => void> = [];
    const queue = new JobQueue(db, {
      dispatch: async () => {
        await new Promise<void>((resolve) => release.push(resolve));
      },
      concurrencyPerInstall: 1,
    });
    queue.enqueue(payload(1, "owner/repo", "review", "a"));
    queue.enqueue(payload(1, "owner/repo", "review", "b"));
    queue.enqueue(payload(1, "owner/repo", "review", "c"));

    expect(queue.pendingCount()).toBe(2); // a running, b + c pending

    release[0]?.();
    await settle();

    expect(queue.pendingCount()).toBe(1); // b running, c pending
  });

  it("marks failed with the error message when dispatch throws", async () => {
    const db = open();
    let calls = 0;
    const queue = new JobQueue(db, {
      dispatch: async () => {
        calls += 1;
        if (calls === 1) {
          throw new Error("boom");
        }
        throw "plain-string-rejection"; // non-Error rejections land in `error` too
      },
      concurrencyPerInstall: 1,
    });
    queue.enqueue(payload(1, "owner/repo", "review", "a"));
    queue.enqueue(payload(1, "owner/repo", "review", "b"));
    await settle();

    expect(calls).toBe(2); // a failed job frees its slot for the next one
    expect(
      db
        .prepare<[], { status: string; error: string | null; finished_at: string | null }>(
          "SELECT status, error, finished_at FROM jobs ORDER BY id",
        )
        .all(),
    ).toEqual([
      { status: "failed", error: "boom", finished_at: expect.any(String) },
      { status: "failed", error: "plain-string-rejection", finished_at: expect.any(String) },
    ]);
  });

  it("rejects a non-positive concurrency cap", () => {
    const db = open();
    expect(() => new JobQueue(db, { dispatch: async () => {}, concurrencyPerInstall: 0 })).toThrow();
    expect(() => new JobQueue(db, { dispatch: async () => {}, concurrencyPerInstall: 1.5 })).toThrow();
  });

  describe("recoverStuck", () => {
    const insertRunning = (db: Database, installId: number, startedAt: string): void => {
      db.prepare<[number, string, string, string, string, string]>(
        "INSERT INTO jobs (install_id, repo, type, status, payload_json, created_at, started_at) VALUES (?, ?, ?, 'running', ?, ?, ?)",
      ).run(installId, "owner/repo", "review", "{}", startedAt, startedAt);
    };

    it("recoverStuck requeues running jobs", async () => {
      const db = open();
      let dispatchCalls = 0;
      const queue = new JobQueue(db, {
        dispatch: async () => {
          dispatchCalls += 1;
        },
        concurrencyPerInstall: 1,
      });
      const staleStarted = new Date(Date.now() - 60_000).toISOString();
      insertRunning(db, 1, staleStarted); // orphaned by a crash a minute ago
      const freshStarted = new Date().toISOString();
      insertRunning(db, 2, freshStarted); // claimed moments ago — must be left alone

      queue.recoverStuck(30_000);

      expect(
        db
          .prepare<[], { install_id: number; status: string; started_at: string | null }>(
            "SELECT install_id, status, started_at FROM jobs ORDER BY id",
          )
          .all(),
      ).toEqual([
        { install_id: 1, status: "pending", started_at: null },
        { install_id: 2, status: "running", started_at: freshStarted },
      ]);
      expect(queue.pendingCount()).toBe(1);
      expect(dispatchCalls).toBe(0); // recovery requeues only — boot calls pump() to start work

      queue.pump(); // the boot flow: recoverStuck(...) then pump()
      await settle();

      expect(dispatchCalls).toBe(1); // the recovered job runs; install 2's fresh job holds its own slot
      expect(jobStatuses(db)).toEqual(["done", "running"]);
    });

    it("recoverStuck leaves pending and terminal rows untouched", () => {
      const db = open();
      const queue = new JobQueue(db, { dispatch: async () => {}, concurrencyPerInstall: 2 });
      const old = new Date(Date.now() - 60_000).toISOString();
      insertRunning(db, 1, old);
      db.prepare<[number, string, string, string, string]>(
        "INSERT INTO jobs (install_id, repo, type, status, payload_json, created_at) VALUES (?, ?, ?, 'pending', ?, ?)",
      ).run(1, "owner/repo", "review", "{}", old);
      db.prepare<[number, string, string, string, string, string]>(
        "INSERT INTO jobs (install_id, repo, type, status, payload_json, created_at, finished_at) VALUES (?, ?, ?, 'done', ?, ?, ?)",
      ).run(1, "owner/repo", "review", "{}", old, old);

      queue.recoverStuck(30_000);

      expect(jobStatuses(db)).toEqual(["pending", "pending", "done"]);
    });

    it("rejects a negative recovery age", () => {
      const db = open();
      const queue = new JobQueue(db, { dispatch: async () => {}, concurrencyPerInstall: 1 });
      expect(() => queue.recoverStuck(-1)).toThrow();
    });
  });
});

describe("Budgets", () => {
  const DAY = "2026-06-15";
  const fixedNow = (): Date => new Date(`${DAY}T10:30:00.000Z`);

  it("budget allows first 50 then blocks", () => {
    const db = open();
    const budgets = new Budgets(db, { installPerDay: 50, now: fixedNow });

    for (let i = 0; i < 49; i += 1) {
      budgets.record(1, "owner/repo");
      expect(budgets.check(1, "owner/repo", 1000).allowed).toBe(true);
    }
    budgets.record(1, "owner/repo"); // 50th run today — the install cap is reached exactly
    expect(budgets.check(1, "owner/repo", 1000)).toEqual({
      allowed: false,
      installRuns: 50,
      repoRuns: 50,
    });

    // The next UTC day resets the counters.
    const nextDay = new Budgets(db, {
      installPerDay: 50,
      now: () => new Date("2026-06-16T00:00:01.000Z"),
    });
    expect(nextDay.check(1, "owner/repo", 1000)).toEqual({ allowed: true, installRuns: 0, repoRuns: 0 });
    nextDay.record(1, "owner/repo");
    expect(nextDay.check(1, "owner/repo", 1000).allowed).toBe(true);
  });

  it("repo cap 20 enforced independently", () => {
    const db = open();
    const budgets = new Budgets(db, { installPerDay: 100, now: fixedNow });

    for (let i = 0; i < 19; i += 1) {
      budgets.record(1, "owner/repo");
      expect(budgets.check(1, "owner/repo", 20).allowed).toBe(true);
    }
    budgets.record(1, "owner/repo"); // 20th run for this repo — its cap is reached exactly
    expect(budgets.check(1, "owner/repo", 20)).toEqual({
      allowed: false,
      installRuns: 20,
      repoRuns: 20,
    });

    // Another repo of the same install has its own repo-day counter, and the
    // install-level budget (100) still has headroom.
    expect(budgets.check(1, "owner/other", 20)).toEqual({ allowed: true, installRuns: 20, repoRuns: 0 });
  });

  it("check reports install and repo counts scoped to the install", () => {
    const db = open();
    const budgets = new Budgets(db, { installPerDay: 5, now: fixedNow });
    budgets.record(1, "owner/a");
    budgets.record(1, "owner/a");
    budgets.record(1, "owner/b");

    expect(budgets.check(1, "owner/a", 20)).toEqual({ allowed: true, installRuns: 3, repoRuns: 2 });
    expect(budgets.check(1, "owner/b", 20)).toEqual({ allowed: true, installRuns: 3, repoRuns: 1 });
    expect(budgets.check(2, "owner/a", 20)).toEqual({ allowed: true, installRuns: 0, repoRuns: 0 });
  });

  it("record updates usage row for the UTC day", () => {
    const db = open();
    // 23:59:59 UTC — the bucket must be the UTC calendar date, not the local one.
    const budgets = new Budgets(db, {
      installPerDay: 10,
      now: () => new Date("2026-03-04T23:59:59.000Z"),
    });
    budgets.record(7, "owner/repo", { inputTokens: 100, outputTokens: 30 });
    budgets.record(7, "owner/repo", { inputTokens: 11, outputTokens: 5 });
    budgets.record(7, "owner/repo"); // no usage reported → zero token deltas

    expect(
      db
        .prepare<
          [],
          { day: string; install_id: number; repo: string; runs: number; tokens_in: number; tokens_out: number }
        >("SELECT day, install_id, repo, runs, tokens_in, tokens_out FROM usage")
        .all(),
    ).toEqual([{ day: "2026-03-04", install_id: 7, repo: "owner/repo", runs: 3, tokens_in: 111, tokens_out: 35 }]);
  });

  it("rejects an invalid install cap", () => {
    const db = open();
    expect(() => new Budgets(db, { installPerDay: 0 })).toThrow();
    expect(() => new Budgets(db, { installPerDay: 1.5 })).toThrow();
    expect(() => new Budgets(db, { installPerDay: -3 })).toThrow();
  });

  it("rejects a negative repo cap", () => {
    const db = open();
    const budgets = new Budgets(db, { installPerDay: 10, now: fixedNow });
    expect(() => budgets.check(1, "owner/repo", -1)).toThrow();
  });
});
