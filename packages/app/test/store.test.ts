import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { InstallSettings } from "@openbot/core";
import { decrypt, encrypt, KEY_BYTES, loadEncryptionKey } from "../src/store/crypto.js";
import { openDb, type Database } from "../src/store/db.js";
import { DEFAULT_INSTALL_SETTINGS, Store } from "../src/store/settings.js";

const SECRET = "test-secret";
const KEY = loadEncryptionKey(SECRET);

interface KeyRowLike {
  provider: string;
  ciphertext: string;
  iv: string;
  tag: string;
}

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
  dir = mkdtempSync(join(tmpdir(), "openbot-store-"));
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

describe("store migrations", () => {
  it("creates all four tables and is idempotent when opened twice", () => {
    const first = open();
    const second = open(); // second connection on the same file while the first is open

    const tables = second
      .prepare<[], { name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all()
      .map((row) => row.name);
    expect(tables).toEqual(["installations", "jobs", "keys", "usage"]);

    // Migrations must never drop data: a row written before reopen survives.
    second
      .prepare<[number, string, string, string, string]>(
        "INSERT INTO jobs (install_id, repo, type, status, payload_json, created_at) VALUES (?, ?, ?, 'pending', ?, ?)",
      )
      .run(1, "owner/repo", "review", "{}", new Date().toISOString());

    first.close();
    const third = open(); // reopen after close — CREATE IF NOT EXISTS must not fail
    const jobs = third.prepare<[], { n: number }>("SELECT COUNT(*) AS n FROM jobs").all();
    expect(jobs[0]?.n).toBe(1);
    third.close();
  });

  it("accepts a job row shaped like JobRecord", () => {
    const db = open();
    db.prepare<[number, string, string, string, string]>(
      "INSERT INTO jobs (install_id, repo, type, status, payload_json, created_at) VALUES (?, ?, ?, 'pending', ?, ?)",
    ).run(7, "owner/repo", "oc", "{}", new Date().toISOString());

    const row = db
      .prepare<[number], { id: number; status: string; result_json: string | null; started_at: string | null; error: string | null }>(
        "SELECT id, status, result_json, started_at, error FROM jobs WHERE install_id = ?",
      )
      .get(7);
    expect(row?.id).toBeGreaterThan(0);
    expect(row?.status).toBe("pending");
    expect(row?.result_json).toBeNull();
    expect(row?.started_at).toBeNull();
    expect(row?.error).toBeNull();
  });
});

describe("store crypto (AES-256-GCM)", () => {
  it("derives a deterministic 32-byte key and rejects an empty secret", () => {
    expect(KEY.length).toBe(KEY_BYTES);
    expect(KEY.equals(loadEncryptionKey(SECRET))).toBe(true);
    expect(KEY.equals(loadEncryptionKey("another-secret"))).toBe(false);
    expect(() => loadEncryptionKey("")).toThrow();
  });

  it("roundtrips encrypt/decrypt for assorted plaintexts", () => {
    const plaintexts = [
      "",
      "hello world",
      "sk-or-v1-0123456789abcdef0123456789abcdef",
      "multi\nline\nünïcodé ✓",
      "🎉".repeat(64),
    ];
    for (const plaintext of plaintexts) {
      expect(decrypt(KEY, encrypt(KEY, plaintext))).toBe(plaintext);
    }
  });

  it("uses a fresh random IV for every encryption", () => {
    const first = encrypt(KEY, "same plaintext");
    const second = encrypt(KEY, "same plaintext");
    expect(first).not.toBe(second);
    expect(first.split(".")[0]).not.toBe(second.split(".")[0]); // different IVs
    expect(decrypt(KEY, first)).toBe("same plaintext");
    expect(decrypt(KEY, second)).toBe("same plaintext");
  });

  it("throws on a tampered blob, wrong key, or malformed blob", () => {
    const blob = encrypt(KEY, "sensitive-value");
    const [iv, tag, ciphertext] = blob.split(".");
    const flipFirst = (part: string): string => (part[0] === "A" ? `B${part.slice(1)}` : `A${part.slice(1)}`);

    expect(() => decrypt(KEY, [flipFirst(iv), tag, ciphertext].join("."))).toThrow();
    expect(() => decrypt(KEY, [iv, flipFirst(tag), ciphertext].join("."))).toThrow();
    expect(() => decrypt(KEY, [iv, tag, flipFirst(ciphertext)].join("."))).toThrow();
    expect(() => decrypt(loadEncryptionKey("wrong-secret"), blob)).toThrow();
    expect(() => decrypt(KEY, "not-a-blob")).toThrow();
    expect(() => decrypt(KEY, [iv, tag].join("."))).toThrow();
    expect(decrypt(KEY, blob)).toBe("sensitive-value"); // sanity: the original still decrypts
  });
});

describe("store settings + provider env", () => {
  it("creates default settings on first read", () => {
    const db = open();
    const store = new Store(db, KEY);

    const settings: InstallSettings = store.getSettings(99);
    expect(settings).toEqual(DEFAULT_INSTALL_SETTINGS);

    const row = db
      .prepare<[number], { app_install_id: number; login: string; settings_json: string; created_at: string }>(
        "SELECT app_install_id, login, settings_json, created_at FROM installations WHERE app_install_id = ?",
      )
      .get(99);
    expect(row).toBeDefined();
    expect(row?.app_install_id).toBe(99);
    expect(JSON.parse(row?.settings_json ?? "")).toEqual({ model: "" });
    expect(row?.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    // A second read must not duplicate the row.
    store.getSettings(99);
    const count = db
      .prepare<[number], { n: number }>("SELECT COUNT(*) AS n FROM installations WHERE app_install_id = ?")
      .get(99);
    expect(count?.n).toBe(1);
  });

  it("setModel persists and works on a not-yet-created install", () => {
    const db = open();
    const store = new Store(db, KEY);

    store.setModel(5, "opencode/some-model");
    expect(store.getSettings(5).model).toBe("opencode/some-model");

    store.setModel(5, "opencode/other-model");
    expect(store.getSettings(5).model).toBe("opencode/other-model");
  });

  it("setProviderEnv roundtrips with ciphertext visibly different from plaintext", () => {
    const db = open();
    const store = new Store(db, KEY);
    const env = {
      OPENROUTER_API_KEY: "sk-or-v1-abcdef0123456789abcdef0123456789",
      ANTHROPIC_API_KEY: "sk-ant-api03-supersecret-value",
    };

    store.setProviderEnv(42, env);

    // Raw rows: the plaintext secret must never appear at rest.
    const rows = db
      .prepare<[number], KeyRowLike>("SELECT provider, ciphertext, iv, tag FROM keys WHERE install_id = ?")
      .all(42);
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(env[row.provider]).toBeDefined();
      expect(row.ciphertext).not.toBe(env[row.provider]);
      expect(row.ciphertext).not.toContain(env[row.provider]);
    }
    expect(JSON.stringify(rows)).not.toContain(env.OPENROUTER_API_KEY);
    expect(JSON.stringify(rows)).not.toContain(env.ANTHROPIC_API_KEY);

    expect(store.getProviderEnv(42)).toEqual(env);
    expect(store.getProviderEnv(43)).toEqual({}); // installs are isolated
    db.close();
  });

  it("setProviderEnv replaces the whole env set", () => {
    const db = open();
    const store = new Store(db, KEY);

    store.setProviderEnv(7, { OLD_KEY: "old-secret" });
    store.setProviderEnv(7, { NEW_KEY: "new-secret" });
    expect(store.getProviderEnv(7)).toEqual({ NEW_KEY: "new-secret" });
    const remaining = db
      .prepare<[number], { provider: string }>("SELECT provider FROM keys WHERE install_id = ?")
      .all(7);
    expect(remaining.map((row) => row.provider)).toEqual(["NEW_KEY"]);

    // Empty string values survive the blob format (trailing empty base64url part).
    store.setProviderEnv(8, { EMPTY: "" });
    expect(store.getProviderEnv(8)).toEqual({ EMPTY: "" });

    store.setProviderEnv(7, {});
    expect(store.getProviderEnv(7)).toEqual({});
  });

  it("rejects a key that is not 32 bytes at construction", () => {
    const db = open();
    expect(() => new Store(db, Buffer.alloc(16))).toThrow();
  });
});
