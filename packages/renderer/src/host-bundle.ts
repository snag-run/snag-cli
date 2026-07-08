// Builds the browser bundle the `snag view` server serves at /snag.js. The
// browser entry (host.ts) imports mount() which imports cytoscape + the dagre
// layout — bare module specifiers a browser can't resolve. esbuild bundles the
// whole graph into one self-contained IIFE so the host page loads a single
// script with no CDN and no import-map. The result is cached: the bundle is
// static (it carries no map data — the map is fetched at runtime), so it is
// built once per process.
//
// esbuild is a build-time dependency of the renderer (it owns the browser host
// wiring); the CLI server consumes the built string. Kept in @snag-run/renderer so
// the browser host and its bundling live next to mount().

import { build } from "esbuild";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

/**
 * The browser entry that is bundled, resolved relative to this module. At
 * runtime this lives in dist/ (host.js beside it); under Vitest it runs from
 * src/ (host.ts). esbuild bundles either, so we pick whichever exists.
 */
function hostEntryPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const js = resolve(here, "host.js");
  return existsSync(js) ? js : resolve(here, "host.ts");
}

let cached: Promise<string> | undefined;

/**
 * Bundle the browser host entry into a self-contained script string.
 *
 * Cached per process: the returned promise is memoized, so repeat calls share
 * one build (and the same resolved string).
 */
export function buildHostBundle(): Promise<string> {
  if (!cached) {
    cached = build({
      entryPoints: [hostEntryPath()],
      bundle: true,
      format: "iife",
      platform: "browser",
      target: "es2020",
      minify: true,
      write: false,
      logLevel: "silent",
    }).then((result) => {
      const out = result.outputFiles?.[0]?.text;
      if (!out) throw new Error("esbuild produced no output for the host bundle");
      return out;
    });
  }
  return cached;
}
