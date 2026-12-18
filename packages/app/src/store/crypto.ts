/**
 * AES-256-GCM encryption for provider keys at rest.
 *
 * Blob format: `iv.tag.ciphertext`, each part base64url (plan Global
 * Constraints). The store-wide key is derived from the `ENCRYPTION_KEY`
 * secret with scrypt; see {@link loadEncryptionKey}.
 *
 * Security invariants honored here:
 * - a fresh random 12-byte IV for every encryption (never reused);
 * - the GCM auth tag is always verified on decryption — a tampered blob or a
 *   wrong key throws instead of returning data;
 * - key material is never logged and never leaves this module's parameters.
 */
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";

/** AES-256 key length in bytes. */
export const KEY_BYTES = 32;

/** AES-GCM standard nonce length (bytes). */
const IV_BYTES = 12;

/** GCM authentication tag length (bytes). */
const TAG_BYTES = 16;

/**
 * Fixed, non-secret application salt that scopes the scrypt derivation to
 * this app's key domain. It is not secret — secrecy lives entirely in the
 * `ENCRYPTION_KEY` secret. (A per-record salt would yield per-record keys,
 * contradicting the single store-wide key handed to `Store(db, key)`.)
 * The `:v1` tag lets the derivation be versioned if it ever changes.
 */
const KEY_DERIVATION_SALT = "openbot:ENCRYPTION_KEY:v1";

/**
 * Derive the 32-byte AES-256-GCM key from the `ENCRYPTION_KEY` secret using
 * scrypt (Node defaults: N=16384, r=8, p=1). Deterministic on purpose: the
 * same secret always yields the same key, so stored blobs survive process
 * restarts. Synchronous by design — this runs once at boot.
 */
export function loadEncryptionKey(secret: string): Buffer {
  if (secret.length === 0) {
    throw new Error("loadEncryptionKey: secret must be a non-empty string");
  }
  return scryptSync(secret, KEY_DERIVATION_SALT, KEY_BYTES);
}

function assertAes256Key(key: Buffer): void {
  if (key.length !== KEY_BYTES) {
    throw new Error(`crypto: key must be exactly ${KEY_BYTES} bytes for AES-256-GCM`);
  }
}

/**
 * Encrypt `plaintext` into the `iv.tag.ciphertext` base64url blob format.
 */
export function encrypt(key: Buffer, plaintext: string): string {
  assertAes256Key(key);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [iv.toString("base64url"), tag.toString("base64url"), ciphertext.toString("base64url")].join(".");
}

/**
 * Decrypt an `iv.tag.ciphertext` base64url blob. Throws if the blob is
 * malformed, was produced with a different key, or was tampered with (GCM
 * authentication failure).
 */
export function decrypt(key: Buffer, blob: string): string {
  assertAes256Key(key);
  const parts = blob.split(".");
  if (parts.length !== 3) {
    throw new Error("decrypt: blob must have the form iv.tag.ciphertext");
  }
  const [ivPart, tagPart, ciphertextPart] = parts;
  const iv = Buffer.from(ivPart, "base64url");
  const tag = Buffer.from(tagPart, "base64url");
  const ciphertext = Buffer.from(ciphertextPart, "base64url");
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
    throw new Error("decrypt: blob has invalid iv or tag lengths");
  }
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch (error) {
    // Wrong key or tampered blob: GCM authentication failed. Surface a single
    // clear error without leaking key material, blob data, or crypto internals.
    throw new Error("decrypt: authentication failed (wrong key or tampered blob)", { cause: error });
  }
}
