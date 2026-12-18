/**
 * Install-level settings and provider-env access on top of the SQLite store.
 *
 * - Settings (`InstallSettings`) live as JSON in `installations.settings_json`;
 *   the row is created lazily on first read so a fresh install needs no prior
 *   write path.
 * - Provider env values (`Record<string, string>`, e.g. API keys) are stored
 *   encrypted at rest in `keys` rows: one row per env var name (`provider`
 *   column holds the env var name), each value sealed with AES-256-GCM in the
 *   `iv.tag.ciphertext` format. The plaintext value never touches disk and is
 *   only ever returned by {@link Store.getProviderEnv}.
 */
import type { InstallSettings } from "@openbot/core";
import { decrypt, encrypt, KEY_BYTES } from "./crypto.js";
import type { Database, Statement } from "./db.js";

/**
 * Settings for an install that has never been configured. `model: ""` means
 * "no install-level override — fall back to the repo config model", matching
 * the plan's own `model: ""` default.
 */
export const DEFAULT_INSTALL_SETTINGS: InstallSettings = { model: "" };

interface InstallationsRow {
  settings_json: string;
}

interface KeyRow {
  provider: string;
  ciphertext: string;
  iv: string;
  tag: string;
}

function nowIso(): string {
  return new Date().toISOString();
}

/** Parse stored settings JSON defensively; anything malformed → defaults. */
function parseSettings(json: string): InstallSettings {
  try {
    const parsed: unknown = JSON.parse(json);
    if (parsed !== null && typeof parsed === "object") {
      const model = (parsed as { model?: unknown }).model;
      if (typeof model === "string") {
        return { model };
      }
    }
  } catch {
    // fall through to defaults: settings must never crash the service
  }
  return { ...DEFAULT_INSTALL_SETTINGS };
}

/**
 * Store facade over the better-sqlite3 handle produced by `openDb`
 * (migrations must already have run — the constructor prepares statements,
 * which fails fast if the tables are missing).
 *
 * The `key` must be the 32-byte key from `loadEncryptionKey`. It is held in
 * memory only, never logged, and only ever fed to the crypto module.
 */
export class Store {
  private readonly db: Database;
  private readonly key: Buffer;

  private readonly selectSettingsStmt: Statement<[number], InstallationsRow>;
  private readonly insertInstallStmt: Statement<[number, string, string]>;
  private readonly updateSettingsStmt: Statement<[string, number]>;
  private readonly selectKeysStmt: Statement<[number], KeyRow>;
  private readonly deleteKeysStmt: Statement<[number]>;
  private readonly insertKeyStmt: Statement<[number, string, string, string, string]>;

  constructor(db: Database, key: Buffer) {
    if (key.length !== KEY_BYTES) {
      throw new Error(`Store: key must be exactly ${KEY_BYTES} bytes (use loadEncryptionKey)`);
    }
    this.db = db;
    this.key = key;

    this.selectSettingsStmt = db.prepare<[number], InstallationsRow>(
      "SELECT settings_json FROM installations WHERE app_install_id = ?",
    );
    this.insertInstallStmt = db.prepare<[number, string, string]>(
      "INSERT OR IGNORE INTO installations (app_install_id, login, settings_json, created_at) VALUES (?, '', ?, ?)",
    );
    this.updateSettingsStmt = db.prepare<[string, number]>(
      "UPDATE installations SET settings_json = ? WHERE app_install_id = ?",
    );
    this.selectKeysStmt = db.prepare<[number], KeyRow>(
      "SELECT provider, ciphertext, iv, tag FROM keys WHERE install_id = ? ORDER BY provider",
    );
    this.deleteKeysStmt = db.prepare<[number]>("DELETE FROM keys WHERE install_id = ?");
    this.insertKeyStmt = db.prepare<[number, string, string, string, string]>(
      "INSERT INTO keys (install_id, provider, ciphertext, iv, tag) VALUES (?, ?, ?, ?, ?)",
    );
  }

  /**
   * Read an install's settings, creating the row with defaults on first read.
   * Subsequent reads do not write.
   */
  getSettings(installId: number): InstallSettings {
    const row = this.selectSettingsStmt.get(installId);
    if (row !== undefined) {
      return parseSettings(row.settings_json);
    }
    this.insertInstallStmt.run(installId, JSON.stringify(DEFAULT_INSTALL_SETTINGS), nowIso());
    const created = this.selectSettingsStmt.get(installId);
    if (created === undefined) {
      throw new Error(`Store: installation ${installId} missing immediately after insert`);
    }
    return parseSettings(created.settings_json);
  }

  /** Set the install-level model override, creating the row if needed. */
  setModel(installId: number, model: string): void {
    const settings = this.getSettings(installId); // ensures the row exists
    this.updateSettingsStmt.run(JSON.stringify({ ...settings, model }), installId);
  }

  /**
   * Decrypt and return the install's provider env. Returns `{}` when nothing
   * is configured. Throws if a stored blob fails authentication (corrupted,
   * or encrypted with a different key) — fail loudly rather than run with a
   * silently missing key.
   */
  getProviderEnv(installId: number): Record<string, string> {
    const env: Record<string, string> = {};
    for (const row of this.selectKeysStmt.all(installId)) {
      env[row.provider] = decrypt(this.key, [row.iv, row.tag, row.ciphertext].join("."));
    }
    return env;
  }

  /**
   * Replace the install's provider env wholesale, inside one transaction:
   * every value is sealed with a fresh random IV into its own `keys` row.
   * Values never appear in plaintext on disk and are never logged.
   */
  setProviderEnv(installId: number, env: Record<string, string>): void {
    const entries = Object.entries(env);
    const apply = this.db.transaction(() => {
      this.deleteKeysStmt.run(installId);
      for (const [provider, value] of entries) {
        const [iv, tag, ciphertext] = encrypt(this.key, value).split(".");
        this.insertKeyStmt.run(installId, provider, ciphertext, iv, tag);
      }
    });
    apply();
  }
}
