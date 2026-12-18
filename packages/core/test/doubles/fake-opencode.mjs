#!/usr/bin/env node
/**
 * Test double standing in for the pinned OpenCode CLI
 * (`opencode run --standalone --format json`). Behavior is pinned by Task 6
 * of the P1 plan and asserted by packages/core/test/runner.test.ts:
 *
 * 1. FIRST, writes `JSON.stringify({ argv: process.argv.slice(2), env:
 *    process.env })` to the file named by `FAKE_OUTFILE` (when set) — before
 *    anything else, so a killed run still proves the child started and
 *    records the exact environment it was given.
 * 2. If `FAKE_SLEEP_MS` is set (positive integer), awaits a busy-loop of that
 *    many milliseconds — a real hang, for timeout tests.
 * 3. Emits the (non-empty) lines of the file named by `FAKE_EVENTS_FILE` to
 *    stdout, one JSONL event per line.
 * 4. If `FAKE_EXIT_CODE` is set (any integer), exits with that code after
 *    stdout has flushed; otherwise exits 0 naturally.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";

// 1) Record argv + the environment the child actually received.
const outfile = process.env.FAKE_OUTFILE;
if (typeof outfile === "string" && outfile.length > 0) {
  writeFileSync(
    outfile,
    JSON.stringify({ argv: process.argv.slice(2), env: process.env }),
    "utf8",
  );
}

// 2) Deliberate busy-loop (not setTimeout): the process must be *running*,
// not idle, when the runner's timeout fires.
const sleepRaw = process.env.FAKE_SLEEP_MS;
if (typeof sleepRaw === "string" && sleepRaw.length > 0) {
  const sleepMs = Number.parseInt(sleepRaw, 10);
  if (Number.isInteger(sleepMs) && sleepMs > 0) {
    await busyLoop(sleepMs);
  }
}

/** Spin the CPU until `ms` have elapsed (blocks the event loop on purpose). */
async function busyLoop(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    // spin
  }
}

// 3) Events → stdout (empty lines skipped, so the events file's trailing
// newline does not become a stray blank event).
const eventsFile = process.env.FAKE_EVENTS_FILE;
let events = "";
if (typeof eventsFile === "string" && eventsFile.length > 0 && existsSync(eventsFile)) {
  const lines = readFileSync(eventsFile, "utf8")
    .split("\n")
    .filter((line) => line.length > 0);
  if (lines.length > 0) {
    events = `${lines.join("\n")}\n`;
  }
}

// 4) Exit code — after stdout has flushed, so process.exit can never
// truncate the emitted events (pipes are asynchronous on every platform).
const exitRaw = process.env.FAKE_EXIT_CODE;

if (events.length > 0) {
  process.stdout.write(events, () => {
    if (exitRaw !== undefined) {
      const code = Number.parseInt(exitRaw, 10);
      if (Number.isInteger(code)) {
        process.exit(code);
      }
    }
  });
} else if (exitRaw !== undefined) {
  const code = Number.parseInt(exitRaw, 10);
  if (Number.isInteger(code)) {
    // Nothing pending on stdout, so a direct exit is safe.
    process.exit(code);
  }
}
// Otherwise: fall off the end → exit code 0.
