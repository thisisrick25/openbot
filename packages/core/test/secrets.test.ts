import { describe, expect, it } from "vitest";

import {
  assertNoConfiguredSecrets,
  sanitizeText,
  SECRET_PATTERNS,
} from "../src/sanitize/secrets.js";

// Planted, clearly fake secret values in realistic shapes (one per class).
const ANTHROPIC_KEY = "sk-ant-api03-4f8a2b6c9d1e3f5a7b9c1d3e5f7a9b1c3d5f7a9b1c3d5f7";
const OPENAI_STYLE_KEY = "sk-proj-Ab12Cd34Ef56Gh78Ij90Kl12";
const GITHUB_CLASSIC_PAT = "ghp_Rqk2mN4pQr6sTu8vWx0yZa2bC4dE6fG8hJ0kL";
const GITHUB_FINE_PAT = "github_pat_11ABCDEF0aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789abcd";
const WEBHOOK_URL = "https://hooks.githubusercontent.com/webhooks/abc123def456789";
const PEM_BLOCK = [
  "-----BEGIN RSA PRIVATE KEY-----",
  "MIIEpAIBAAKCAQEA7f5a3b1c9d2e4f6a8b0c2d4e6f8a0b2c4d6e8f0a2b4c6d8e",
  "f0a2b4c6d8e0f2a4b6c8d0e2f4a6b8c0d2e4f6a8b0c2d4e6f8a0b2c4d6e8f0a2",
  "-----END RSA PRIVATE KEY-----",
].join("\n");

describe("sanitizeText: pattern classes", () => {
  it("redacts an Anthropic sk-ant- key wholesale and reports the pattern", () => {
    const out = sanitizeText(`Found a leaked key: ${ANTHROPIC_KEY} in .env`, []);

    expect(out.text).toBe("Found a leaked key: [REDACTED] in .env");
    expect(out.findings).toEqual(["anthropic-key"]);
  });

  it("redacts a generic sk- key (20+ chars) and reports the pattern", () => {
    const out = sanitizeText(`key: ${OPENAI_STYLE_KEY}`, []);

    expect(out.text).toBe("key: [REDACTED]");
    expect(out.findings).toEqual(["generic-sk-key"]);
  });

  it("redacts a GitHub classic ghp_ token and reports the pattern", () => {
    const out = sanitizeText(`token ${GITHUB_CLASSIC_PAT} leaked`, []);

    expect(out.text).toBe("token [REDACTED] leaked");
    expect(out.findings).toEqual(["github-classic-pat"]);
  });

  it("redacts a GitHub fine-grained github_pat_ token and reports the pattern", () => {
    const out = sanitizeText(`pat ${GITHUB_FINE_PAT} leaked`, []);

    expect(out.text).toBe("pat [REDACTED] leaked");
    expect(out.findings).toEqual(["github-fine-grained-pat"]);
  });

  it("redacts a whole PEM private key block and reports the pattern", () => {
    const out = sanitizeText(`leaked:\n${PEM_BLOCK}\nrotate it`, []);

    expect(out.text).toBe("leaked:\n[REDACTED]\nrotate it");
    expect(out.text).not.toContain("BEGIN");
    expect(out.text).not.toContain("MIIEpA");
    expect(out.findings).toEqual(["pem-private-key"]);
  });

  it("redacts key=value / key: value assignments (whole match, quotes included)", () => {
    const out = sanitizeText(
      'config:\n  API_KEY = "PlainAssignValue1234567890"\n  secret: "AnotherAssignValue12345678"\n  retries: 3',
      [],
    );

    expect(out.text).toBe("config:\n  [REDACTED]\n  [REDACTED]\n  retries: 3");
    expect(out.findings).toEqual(["credential-assignment"]);
  });

  it("redacts hooks.githubusercontent.com URLs wholesale", () => {
    const out = sanitizeText(`payload delivered to ${WEBHOOK_URL} at 12:00`, []);

    expect(out.text).toBe("payload delivered to [REDACTED] at 12:00");
    expect(out.findings).toEqual(["github-webhook-url"]);
  });

  it("redacts any URL carrying a token query param wholesale", () => {
    const first = sanitizeText(
      "redirect https://example.com/oauth/cb?state=xyz&access_token=abcdef123456 done",
      [],
    );
    const second = sanitizeText("see https://example.com/files?token=zzz123yyy456 for the log", []);

    expect(first.text).toBe("redirect [REDACTED] done");
    expect(first.findings).toEqual(["token-query-param-url"]);
    expect(second.text).toBe("see [REDACTED] for the log");
    expect(second.findings).toEqual(["token-query-param-url"]);
  });
});

describe("sanitizeText: behavior", () => {
  it("leaves plain text byte-identical with no findings", () => {
    const plain = "LGTM! The retry guard in src/retry.ts now covers the final attempt. Nice catch!";

    expect(sanitizeText(plain, [])).toEqual({ text: plain, findings: [] });
  });

  it("does not redact prose lookalikes like task-… (word-boundary prefix shapes)", () => {
    const prose = "task-e2e-integration-tests-passed";

    expect(sanitizeText(prose, [])).toEqual({ text: prose, findings: [] });
  });

  it("is idempotent: sanitizing already-sanitized output changes nothing", () => {
    const messy =
      `key ${ANTHROPIC_KEY} and ${GITHUB_CLASSIC_PAT}\n${PEM_BLOCK}\n` +
      `webhook ${WEBHOOK_URL} token=${"a".repeat(24)}`;

    const first = sanitizeText(messy, []);
    const second = sanitizeText(first.text, []);

    expect(second.text).toBe(first.text);
    expect(second.findings).toEqual([]);
  });

  it("reports multiple distinct patterns for mixed text", () => {
    const out = sanitizeText(`${ANTHROPIC_KEY} and ${GITHUB_CLASSIC_PAT}`, []);

    expect(out.findings).toEqual(["anthropic-key", "github-classic-pat"]);
    expect(out.text).toBe("[REDACTED] and [REDACTED]");
  });

  it("never redacts a configured secret value — it stays verbatim for the hard-fail gate", () => {
    const configured = GITHUB_CLASSIC_PAT;

    const out = sanitizeText(`diff mentions ${configured}`, [configured]);

    expect(out.text).toBe(`diff mentions ${configured}`);
    expect(out.findings).toEqual([]);
    // The restored value is still visible to assertNoConfiguredSecrets.
    expect(() => assertNoConfiguredSecrets(out.text, [configured])).toThrow(/configured secret/i);
  });

  it("redacts random shape matches while preserving a configured value in the same text", () => {
    const configured = "ghp_C0nfiguredTokenValue1234567890";

    const out = sanitizeText(`${configured} and ${GITHUB_CLASSIC_PAT}`, [configured]);

    expect(out.text).toBe(`${configured} and [REDACTED]`);
    expect(out.findings).toEqual(["github-classic-pat"]);
    expect(() => assertNoConfiguredSecrets(out.text, [configured])).toThrow(/configured secret/i);
  });

  it("leaves configured values that match no shape untouched too", () => {
    const passphrase = "correct-horse-battery-staple";

    const out = sanitizeText(`my password is ${passphrase}`, [passphrase]);

    expect(out.text).toBe(`my password is ${passphrase}`);
    expect(out.findings).toEqual([]);
    expect(() => assertNoConfiguredSecrets(out.text, [passphrase])).toThrow(/configured secret/i);
  });

  it("ignores configured values of 8 characters or fewer", () => {
    const short8 = "abcd1234";
    const text = `value ${short8} stays`;

    expect(sanitizeText(text, [short8, "tiny", ""])).toEqual({ text, findings: [] });
    expect(() => assertNoConfiguredSecrets(text, [short8, "tiny"])).not.toThrow();
  });
});

describe("assertNoConfiguredSecrets", () => {
  it("throws when a configured value appears and never echoes the value", () => {
    const secret = GITHUB_CLASSIC_PAT;
    const text = `agent output contains ${secret}`;

    expect(() => assertNoConfiguredSecrets(text, [secret])).toThrow(/configured secret/i);
    try {
      assertNoConfiguredSecrets(text, [secret]);
      expect.unreachable("assertNoConfiguredSecrets must throw");
    } catch (err) {
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).not.toContain(secret);
    }
  });

  it("passes on clean text", () => {
    expect(() =>
      assertNoConfiguredSecrets("all clean, nothing to see", [GITHUB_CLASSIC_PAT, ANTHROPIC_KEY]),
    ).not.toThrow();
  });

  it("throws when any one of several configured values appears", () => {
    const secrets = [ANTHROPIC_KEY, GITHUB_CLASSIC_PAT];

    expect(() => assertNoConfiguredSecrets("nothing here", secrets)).not.toThrow();
    expect(() => assertNoConfiguredSecrets(`oops ${GITHUB_CLASSIC_PAT}`, secrets)).toThrow(
      /configured secret/i,
    );
  });

  it("enforces 9-char values but ignores 8-char values", () => {
    expect(() => assertNoConfiguredSecrets("x 123456789 y", ["123456789"])).toThrow(
      /configured secret/i,
    );
    expect(() => assertNoConfiguredSecrets("x 12345678 y", ["12345678"])).not.toThrow();
  });
});

describe("SECRET_PATTERNS", () => {
  it("is a pinned list of global regexes", () => {
    expect(SECRET_PATTERNS.length).toBeGreaterThan(0);
    for (const pattern of SECRET_PATTERNS) {
      expect(pattern).toBeInstanceOf(RegExp);
      expect(pattern.global).toBe(true);
    }
  });
});
