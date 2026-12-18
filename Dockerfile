# openbot — production image (P1, plan Task 16)
#
# Multi-stage build:
#   deps     — workspace manifests + full pnpm install (dev deps kept for tsc)
#   build    — TypeScript build of @openbot/core then @openbot/app
#   deploy   — `pnpm deploy --prod` of @openbot/app (dist + prod node_modules)
#   opencode — checksum-verified pinned OpenCode CLI (scripts/install-opencode.sh)
#   runtime  — node:22-slim + git + ca-certificates + the two artifacts above
#
# better-sqlite3 is a native dependency; it ships prebuilt binaries for
# linux-x64/Node 22 (ABI 127), so build tools are installed in the builder
# stage only as a fallback for node-gyp if a prebuilt download fails — they
# never reach the runtime image.

# ---------------------------------------------------------------------------
# Global build args (single source for the pinned OpenCode version).
# Must stay in sync with OPENCODE_DEFAULT_VERSION in packages/core/src/versions.ts.
# ---------------------------------------------------------------------------
ARG OPENCODE_VERSION=2.6.1
ARG NODE_IMAGE=node:22-slim

# --- deps: manifests + install ---------------------------------------------
FROM ${NODE_IMAGE} AS deps
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
WORKDIR /src

# pnpm from the version pinned in the root package.json `packageManager` field.
RUN corepack enable

COPY package.json pnpm-workspace.yaml ./
COPY packages/core/package.json packages/core/
COPY packages/app/package.json packages/app/

# No pnpm-lock.yaml is committed yet (Task 16 note: add one and switch this to
# `pnpm install --frozen-lockfile` for reproducible image builds).
# Build tools are a node-gyp fallback for better-sqlite3 if no prebuilt
# binary matches; they are dropped before the runtime stage.
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/* \
 && pnpm install --frozen-lockfile=false

# --- build: compile the workspace ------------------------------------------
FROM deps AS build
WORKDIR /src

COPY packages/core packages/core
COPY packages/app packages/app
RUN pnpm --filter @openbot/core build \
 && pnpm --filter @openbot/app build

# --- deploy: standalone @openbot/app (dist + prod node_modules) ------------
FROM build AS deploy
WORKDIR /src

# `pnpm deploy` emits a self-contained package tree (package.json, dist/,
# pruned production node_modules including the native better-sqlite3 build).
RUN pnpm --filter @openbot/app deploy --prod /out

# --- opencode: pinned, checksum-verified CLI -------------------------------
FROM ${NODE_IMAGE} AS opencode
ARG OPENCODE_VERSION

# curl + ca-certificates are needed by the install script; this stage is
# discarded — only the verified binary is copied onward.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl \
 && rm -rf /var/lib/apt/lists/*

COPY scripts/install-opencode.sh /tmp/install-opencode.sh
RUN chmod +x /tmp/install-opencode.sh \
 && /tmp/install-opencode.sh "${OPENCODE_VERSION}" linux x64

# --- runtime: minimal service image ----------------------------------------
FROM ${NODE_IMAGE} AS runtime
ARG OPENCODE_VERSION

# git is required at RUNTIME (the engine shallow-clones PR workspaces);
# ca-certificates for GitHub API/webhook TLS.
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates \
 && rm -rf /var/lib/apt/lists/*

# Non-root service user (fixed UID so host-side `chown 10001` on bind mounts
# like ./data works predictably).
RUN groupadd --gid 10001 openbot \
 && useradd --uid 10001 --gid 10001 --create-home --shell /usr/sbin/nologin openbot \
 && mkdir -p /data \
 && chown -R openbot:openbot /data

ENV NODE_ENV=production \
    OPENCODE_BIN=/usr/local/bin/opencode \
    OPENCODE_VERSION=${OPENCODE_VERSION}

COPY --from=opencode /usr/local/bin/opencode /usr/local/bin/opencode
COPY --from=deploy --chown=openbot:openbot /out /app

USER openbot
WORKDIR /app

EXPOSE 3000

# The service serves GET /healthz (see packages/app/src/server.ts); use node
# itself for the probe — the runtime image has no curl.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# Entry point from packages/app (main: ./dist/index.js).
CMD ["node", "dist/index.js"]
