import { makeLogger } from "../log.js";

const log = makeLogger("sanitize");

/**
 * The single replacement token for every redacted span. It is chosen so that
 * no pattern below can match it or recombine with surrounding text — running
 * {@link sanitizeText} on its own output changes nothing (idempotency).
 */
const REDACTED = "[REDACTED]";

/**
 * Configured secret values longer than this are enforced by
 * {@link assertNoConfiguredSecrets} and protected from redaction in
 * {@link sanitizeText}. Values of 8 characters or fewer are ignored by both
 * gates: too short to be a real provider key, and far too short to police
 * with substring matching without drowning in false positives.
 */
const MIN_KNOWN_SECRET_LENGTH = 8;

/** A pinned secret shape: the finding name it reports and its regex. */
interface PatternDef {
  readonly name: string;
  readonly regex: RegExp;
}

/**
 * The pinned secret-shape list, in application order. Order matters:
 *
 * - PEM blocks first: their base64 body is arbitrary text that could
 *   otherwise half-match other shapes, and a block must be redacted whole.
 * - `sk-ant-` before generic `sk-`: the more specific prefix wins the
 *   finding name (either pattern would fully redact the token).
 * - Token prefixes before the key=value assignment: `token=ghp_…` is
 *   reported as a `github-classic-pat` finding, which is more precise.
 * - URLs last: they are the broadest span and may contain other shapes.
 */
const PATTERN_DEFS: readonly PatternDef[] = [
  {
    name: "pem-private-key",
    // -----BEGIN [RSA|OPENSSH|EC|ENCRYPTED|…] PRIVATE KEY----- … -----END … PRIVATE KEY-----
    regex: /-----BEGIN[A-Z ]*PRIVATE KEY-----[\s\S]*?-----END[A-Z ]*PRIVATE KEY-----/g,
  },
  {
    name: "anthropic-key",
    // Anthropic keys: `sk-ant-…` followed by key material.
    regex: /\bsk-ant-[A-Za-z0-9_-]{10,}/g,
  },
  {
    name: "github-fine-grained-pat",
    // GitHub fine-grained personal access tokens: `github_pat_…`.
    regex: /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  },
  {
    name: "github-classic-pat",
    // GitHub classic personal access tokens: `ghp_…`.
    regex: /\bghp_[A-Za-z0-9]{16,}/g,
  },
  {
    name: "slack-token",
    // Slack tokens: `xoxb-` / `xoxa-` / `xoxp-` / `xoxr-` …
    regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,
  },
  {
    name: "generic-sk-key",
    // Generic provider keys: `sk-` plus 20 or more key-material characters
    // (OpenAI-style `sk-…` / `sk-proj-…` and friends).
    regex: /\bsk-[A-Za-z0-9_-]{20,}/g,
  },
  {
    name: "credential-assignment",
    // Pinned assignment shape: (api[_-]?key|token|secret) = "…20+ chars…",
    // case-insensitive. Deliberately NO word boundary before the key, exactly
    // as pinned — `client_secret=…` must be caught too.
    regex: /(?:api[_-]?key|token|secret)\s*[:=]\s*["']?[A-Za-z0-9_-]{20,}["']?/gi,
  },
  {
    name: "github-webhook-url",
    // Any URL on hooks.githubusercontent.com (webhook URLs carry tokens).
    regex: /https?:\/\/[^\s"'<>()]*hooks\.githubusercontent\.com[^\s"'<>()]*/gi,
  },
  {
    name: "token-query-param-url",
    // Any URL carrying a credential query param (`?token=`, `&access_token=`,
    // `?api_key=`, `&secret=`, `&auth=`, `&sig`/`&signature=`). The whole URL
    // is redacted — a URL that needed a token in it is a URL that leaks one.
    regex:
      /https?:\/\/[^\s"'<>()]*(?:\?|&)(?:access_)?(?:token|secret|api[_-]?key|auth|sig(?:nature)?)=[^\s"'<>()]*/gi,
  },
];

/**
 * The pinned list of secret shapes, for consumers that need the raw regexes
 * (tests, tooling). {@link sanitizeText} applies exactly these, in order.
 */
export const SECRET_PATTERNS: RegExp[] = PATTERN_DEFS.map((def) => def.regex);

/**
 * Known configured secret values that both gates act on: exact strings longer
 * than {@link MIN_KNOWN_SECRET_LENGTH}, deduplicated. Shorter values are
 * ignored by design (see {@link MIN_KNOWN_SECRET_LENGTH}).
 */
function enforceableKnownSecrets(knownSecrets: string[]): string[] {
  const unique = new Set<string>();
  for (const secret of knownSecrets) {
    if (typeof secret === "string" && secret.length > MIN_KNOWN_SECRET_LENGTH) {
      unique.add(secret);
    }
  }
  return [...unique];
}

/** A known secret temporarily swapped out of the text, with its placeholder. */
interface MaskedSecret {
  readonly sentinel: string;
  readonly secret: string;
}

/**
 * Replace every occurrence of each known secret with an unlikely placeholder
 * so shape redaction cannot swallow (and thereby silently rewrite) a
 * configured value. The sentinel is extended with NULs until it does not
 * collide with the current working text.
 */
function maskKnownSecrets(
  text: string,
  secrets: readonly string[],
): { work: string; masks: MaskedSecret[] } {
  if (text === "" || secrets.length === 0) return { work: text, masks: [] };
  const masks: MaskedSecret[] = [];
  let work = text;
  for (const secret of secrets) {
    if (!work.includes(secret)) continue;
    let sentinel = `\u0000OBMASK${masks.length}\u0000`;
    while (work.includes(sentinel)) sentinel = `\u0000${sentinel}`;
    // split/join, not String.replace: replacement strings interpret `$&`-style
    // sequences, and secret values may contain `$`.
    work = work.split(secret).join(sentinel);
    masks.push({ sentinel, secret });
  }
  return { work, masks };
}

/** Put the masked known secrets back, verbatim, at their original positions. */
function unmaskKnownSecrets(text: string, masks: readonly MaskedSecret[]): string {
  let out = text;
  for (const { sentinel, secret } of masks) {
    out = out.split(sentinel).join(secret);
  }
  return out;
}

/**
 * Redact secret-shaped matches in `text` with `[REDACTED]`, in place.
 *
 * This is the shape-based half of the sanitizer gate (global constraint:
 * "regex-shape findings → redacted in place with `[REDACTED]`"). Every match
 * of every pattern in {@link SECRET_PATTERNS} — PEM blocks, provider token
 * prefixes, key=value assignments, sensitive URLs — is replaced wholesale
 * with the literal token `[REDACTED]`, and the pattern's finding name is
 * reported in `findings` (each name at most once, in application order).
 *
 * `knownSecrets` are the install's configured provider key VALUES, passed so
 * that sanitizeText can deliberately NOT touch them: an exact configured
 * value (length > 8) is masked out for the duration of redaction and restored
 * verbatim afterwards. A leaked configured key is a hard failure detected by
 * {@link assertNoConfiguredSecrets} — never a silent rewrite into
 * `[REDACTED]` that would hide the leak from the gate (and from the logs).
 *
 * Idempotent: the output contains nothing any pattern can match, so
 * `sanitizeText(sanitizeText(t).text, ks).text === sanitizeText(t, ks).text`.
 * Regexes are cloned per call, so no `lastIndex` state can leak between
 * calls. Logs carry finding names only — never matched text.
 */
export function sanitizeText(
  text: string,
  knownSecrets: string[],
): { text: string; findings: string[] } {
  const secrets = enforceableKnownSecrets(knownSecrets);
  const { work, masks } = maskKnownSecrets(text, secrets);

  const findings: string[] = [];
  let out = work;
  for (const def of PATTERN_DEFS) {
    // Fresh regex per application: global regexes carry lastIndex across
    // .test()/.exec() calls; cloning makes each application stateless.
    const re = new RegExp(def.regex.source, def.regex.flags);
    const after = out.replace(re, REDACTED);
    if (after !== out) {
      findings.push(def.name);
      out = after;
    }
  }

  const restored = unmaskKnownSecrets(out, masks);
  if (findings.length > 0) {
    log.debug({ findings }, "sanitize: redacted secret-shaped matches");
  }
  return { text: restored, findings };
}

/**
 * Hard-fail gate: throw if any configured secret VALUE appears in `text`.
 *
 * This is the exact-match half of the sanitizer gate (global constraint: "an
 * exact match of a configured key value → job fails, nothing posted"). It
 * never redacts and never returns a sanitized variant — the caller must treat
 * a throw as "this job produced a leak; post nothing". Only configured values
 * longer than 8 characters are enforced; shorter values are ignored (see
 * {@link MIN_KNOWN_SECRET_LENGTH}). Matching is exact and case-sensitive.
 *
 * The thrown error's message intentionally never contains the secret value
 * itself — it would leak the key into job logs.
 */
export function assertNoConfiguredSecrets(text: string, knownSecrets: string[]): void {
  const secrets = enforceableKnownSecrets(knownSecrets);
  for (let i = 0; i < secrets.length; i++) {
    const secret = secrets[i];
    if (text.includes(secret)) {
      log.warn(
        { index: i, length: secret.length },
        "assert: configured secret value found in output — failing the job, nothing will be posted",
      );
      throw new Error(
        `configured secret value detected in agent output (length ${secret.length}); ` +
          "refusing to post — the job fails and nothing is posted",
      );
    }
  }
}
