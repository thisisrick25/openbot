/**
 * Pinned OpenCode CLI version (ONE version pinned at app level).
 *
 * Set to the latest stable 2.x release at scaffold time — npm dist-tag
 * `latest` of `@opencode/cli`, re-verified live on 2026-12-17 during the
 * Task 1 reconciliation pass (2.6.1; the GitHub releases "latest" endpoint
 * only surfaces subcomponent tags, so npm is the authoritative source).
 * Production installs must verify the artifact checksum before use.
 */
export const OPENCODE_DEFAULT_VERSION = "2.6.1";
