import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

/**
 * Resolve `@openbot/core` to its TypeScript sources so app tests run against
 * core source without requiring a prior `pnpm build` of core. Runtime
 * resolution is unchanged: the workspace package still points at `dist/`.
 * Exact-match alias only — subpath specifiers fall through to package exports.
 */
const coreSrcIndex = fileURLToPath(new URL("../core/src/index.ts", import.meta.url));

export default defineConfig({
  resolve: {
    alias: [{ find: /^@openbot\/core$/, replacement: coreSrcIndex }],
  },
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
  },
});
