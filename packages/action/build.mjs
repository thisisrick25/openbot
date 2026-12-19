/**
 * esbuild bundler for the openbot GitHub Action (P2, Action shell).
 *
 * Produces a single self-contained `dist/index.js`: the action entrypoint
 * plus the whole `@openbot/core` engine inlined (no external imports — an
 * Actions runner executes the committed bundle directly, without installing
 * dependencies). Format ESM, platform node, target Node 22.
 */
import { build } from "esbuild";

await build({
  entryPoints: ["src/index.ts"],
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  outfile: "dist/index.js",
  // Externalize pino (load from node_modules at runtime where require("node:os") works)
  // and Node built-ins so require("node:os") resolves at runtime.
  external: [
    "pino",
    "node:os",
    "node:fs",
    "node:fs/promises",
    "node:path",
    "node:crypto",
    "node:child_process",
    "node:util",
    "node:events",
    "node:url",
    "node:buffer",
    "node:stream",
  ],
  // Keep the bundle deterministic and reviewable.
  minify: false,
  sourcemap: false,
  logLevel: "info",
});
