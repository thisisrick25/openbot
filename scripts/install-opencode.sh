#!/usr/bin/env bash
#
# install-opencode.sh VERSION OS ARCH
#
# Downloads the pinned OpenCode CLI release tarball for OS/ARCH from the
# official anomalyco/opencode GitHub releases, verifies its sha256 checksum
# against a checksum PINNED IN THIS SCRIPT (v2.6.1 linux-x64 verified against
# the release's SHA256SUMS asset and the GitHub API asset digest on
# 2026-12-17), and extracts the binary to /usr/local/bin/opencode.
#
# Fails loudly (non-zero exit) on: wrong argument count, unsupported OS/ARCH,
# download failure, or ANY checksum mismatch. Never installs an unverified
# binary.
#
# Usage: install-opencode.sh VERSION OS ARCH
#   e.g.  install-opencode.sh 2.6.1 linux x64
#
# POSIX-safe constructs throughout (no arrays, no [[ ]], no local -n), so the
# script also runs correctly under `sh script.sh` / `RUN sh -c` if invoked
# that way; the bash shebang is used because the Dockerfile runs it with bash.

set -euo pipefail

# --- Arguments -------------------------------------------------------------

if [ "$#" -ne 3 ]; then
  echo "usage: $0 VERSION OS ARCH" >&2
  echo "example: $0 ${OPENCODE_DEFAULT_VERSION:-2.6.1} linux x64" >&2
  exit 64
fi

VERSION="$1"
OS="$2"
ARCH="$3"

# Restrict every argument to [A-Za-z0-9._-]: they are interpolated into a
# URL and into a variable name that is expanded via eval below, so this
# closes any shell-metacharacter injection and rejects bad inputs loudly.
case "$VERSION$OS$ARCH" in
  *[!A-Za-z0-9._-]*)
    echo "ERROR: VERSION/OS/ARCH may only contain [A-Za-z0-9._-]." >&2
    exit 64
    ;;
esac

# --- Pinned checksums (NEVER edit a value without re-verifying the release) --
#
# Source of truth for each entry: the SHA256SUMS asset of the corresponding
# v<VERSION> release on https://github.com/anomalyco/opencode/releases,
# cross-checked against the GitHub release API's per-asset `digest` field.
# Checksum variable keys are "<OS>_<ARCH>"; the non-baseline glibc tarball is the default.
# shellcheck disable=SC2034  # used via eval below
PINNED_SHA256_opencode_2_6_1_linux_x64="90802c57ae6c1aab322744314812c9ca4c9aee5ea994d3f79d55d48036e5ea02"
# shellcheck disable=SC2034
PINNED_SHA256_opencode_2_6_1_linux_arm64="cbd33246b6e4766fc9f0fc6eae5617fbe9dc926aac841d6e6c1090ad4f8925b1"

# --- Checksum lookup ---------------------------------------------------------

# 2.6.1 -> 2_6_1 (dots are invalid in identifier names); `tr` keeps this
# runnable under plain POSIX sh as well as bash.
version_num="$(printf '%s' "$VERSION" | tr '.' '_')"
key="${OS}_${ARCH}"
var_name="PINNED_SHA256_opencode_${version_num}_${key}"

# Indirect expansion: eval on a single-quoted template whose only dynamic
# part is var_name, which the case-guard above constrains to [A-Za-z0-9._-].
pinned="$(eval 'printf "%s" "${'"$var_name"':-}"')"
if [ -z "$pinned" ]; then
  echo "ERROR: no pinned sha256 for opencode v${VERSION} ${OS}/${ARCH}." >&2
  echo "Add it to this script after verifying it against the release's" >&2
  echo "SHA256SUMS asset and the GitHub API asset digest; never guess." >&2
  exit 65
fi

# --- Download ----------------------------------------------------------------

# Asset naming verified against the v2.6.1 release page (2026-12-17):
#   opencode-<OS>-<ARCH>.tar.gz  +  combined SHA256SUMS
# (There are no per-asset .sha256 files; the release ships one SHA256SUMS.)
BASE_URL="https://github.com/anomalyco/opencode/releases/download/v${VERSION}"
TARBALL="opencode-${OS}-${ARCH}.tar.gz"

TMPDIR_DL="$(mktemp -d)"
trap 'rm -rf "$TMPDIR_DL"' EXIT

echo "Downloading ${BASE_URL}/${TARBALL}"
curl --fail --location --silent --show-error \
  --output "${TMPDIR_DL}/${TARBALL}" \
  "${BASE_URL}/${TARBALL}"

# --- Verify ------------------------------------------------------------------

# `sha256sum -c` needs "<sha256>  <filename>" (two spaces); run it with the
# tarball's basename as cwd so the line matches the downloaded file. Exit
# non-zero (via set -e) on ANY mismatch, and fail closed if sha256sum itself
# is missing — verification is mandatory, not optional.
command -v sha256sum >/dev/null 2>&1 || {
  echo "ERROR: sha256sum not available; refusing to install unverified binary." >&2
  exit 66
}
echo "${pinned}  ${TARBALL}" > "${TMPDIR_DL}/expected.sha256"
( cd "$TMPDIR_DL" && sha256sum -c expected.sha256 )

# --- Install -----------------------------------------------------------------

# The release tarball contains the `opencode` binary at its archive root
# (documented upstream layout). Extract everything, then verify the binary is
# where we expect before installing it onto PATH — a layout change fails
# loudly here instead of installing nothing.
tar -xzf "${TMPDIR_DL}/${TARBALL}" -C "$TMPDIR_DL"
if [ ! -f "${TMPDIR_DL}/opencode" ]; then
  echo "ERROR: ${TARBALL} does not contain an 'opencode' binary at its root;" >&2
  echo "the release layout may have changed. Inspect the tarball and update" >&2
  echo "this script (and the pinned checksum) against the v${VERSION} release." >&2
  exit 67
fi
install -m 0755 "${TMPDIR_DL}/opencode" /usr/local/bin/opencode

echo "Installed /usr/local/bin/opencode (v${VERSION}, ${OS}/${ARCH}, checksum verified)."
