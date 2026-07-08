// The renderer's own package version, read from its package.json at module
// load. It keys the CLI's cross-invocation host-bundle cache (#130): the bundle
// is rebuilt only when the renderer version changes. package.json sits one
// level above this module in both layouts — dist/version.js -> ../package.json
// and (under Vitest) src/version.ts -> ../package.json — so a single "../"
// resolves in both. The package's `exports` map blocks a bare
// `@snag-run/renderer/package.json` import, so we read the file by path instead.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

function readRendererVersion(): string {
  // This runs at module init, so any throw here would crash every import of
  // the renderer. The version only keys a cache, so an unreadable/malformed
  // package.json falls back to the sentinel rather than taking the app down.
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const pkgPath = resolve(here, "..", "package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
      version?: string;
    };
    return pkg.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

/** The `@snag-run/renderer` package version (e.g. "0.0.0"). */
export const RENDERER_VERSION: string = readRendererVersion();
