import {
  mkdtempSync,
  rmSync,
  existsSync,
  readFileSync,
  writeFileSync,
  readdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cachedHostBundle,
  hostBundleCachePath,
  looksLikeHostBundle,
  runView,
} from "../src/commands/view.js";

// The host bundle is static per renderer version, so `snag view` caches it to a
// version-keyed file and reuses it across invocations (#130). These tests drive
// the cache with a temp dir + a spy builder — no esbuild, no real cache file.

// A stand-in for the real bundle: it just has to look like the built esbuild
// IIFE (opens with the IIFE preamble) so the cache's content guard trusts it.
const BUILT = '"use strict";(()=>{/* built bundle */})();';

let cacheDir: string;

beforeEach(() => {
  cacheDir = mkdtempSync(join(tmpdir(), "snag-view-cache-"));
});
afterEach(() => {
  rmSync(cacheDir, { recursive: true, force: true });
});

describe("cachedHostBundle — version-keyed bundle cache", () => {
  it("builds + writes the version-keyed file on a cold cache", async () => {
    const build = vi.fn(async () => BUILT);

    const out = await cachedHostBundle(cacheDir, "1.2.3", build);

    expect(out).toBe(BUILT);
    expect(build).toHaveBeenCalledTimes(1);
    const file = hostBundleCachePath(cacheDir, "1.2.3");
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file, "utf8")).toBe(BUILT);
  });

  it("reuses the cache on a second call with an unchanged version — no rebuild", async () => {
    const build = vi.fn(async () => BUILT);

    await cachedHostBundle(cacheDir, "1.2.3", build);
    const second = await cachedHostBundle(cacheDir, "1.2.3", build);

    expect(second).toBe(BUILT);
    // The builder ran exactly once: the second call was a cache hit.
    expect(build).toHaveBeenCalledTimes(1);
  });

  it("writes atomically: leaves only the final file, no temp residue", async () => {
    const build = vi.fn(async () => BUILT);

    await cachedHostBundle(cacheDir, "1.2.3", build);

    // The bundle lands via a sibling temp file + rename, so a successful write
    // must leave exactly the final cache file behind — no `.tmp` leftover.
    const entries = readdirSync(cacheDir);
    expect(entries).toEqual([`snag-host-bundle-1.2.3.js`]);
  });

  it("rebuilds when the version changes (per-version cache files)", async () => {
    const build = vi.fn(async () => BUILT);

    await cachedHostBundle(cacheDir, "1.2.3", build);
    await cachedHostBundle(cacheDir, "1.3.0", build);

    expect(build).toHaveBeenCalledTimes(2);
    expect(existsSync(hostBundleCachePath(cacheDir, "1.2.3"))).toBe(true);
    expect(existsSync(hostBundleCachePath(cacheDir, "1.3.0"))).toBe(true);
  });

  it("self-heals a poisoned cache: rebuilds + overwrites wrong content", async () => {
    const build = vi.fn(async () => BUILT);
    const file = hostBundleCachePath(cacheDir, "1.2.3");
    // A wrong-content file at the version path (e.g. a leftover test fixture):
    // exactly the kind of poison that hangs the viewer on "Loading Snag Map…".
    writeFileSync(file, "/* fake bundle */", "utf8");

    const out = await cachedHostBundle(cacheDir, "1.2.3", build);

    // The bad cache is not served — it is rebuilt and overwritten on disk.
    expect(out).toBe(BUILT);
    expect(build).toHaveBeenCalledTimes(1);
    expect(readFileSync(file, "utf8")).toBe(BUILT);
  });
});

describe("looksLikeHostBundle — cache content guard", () => {
  it("accepts the built esbuild IIFE preamble", () => {
    expect(looksLikeHostBundle('"use strict";(()=>{var a=1;})();')).toBe(true);
    expect(looksLikeHostBundle("(()=>{})();")).toBe(true);
  });

  it("rejects placeholders, comments, and empty files", () => {
    expect(looksLikeHostBundle("/* fake bundle */")).toBe(false);
    expect(looksLikeHostBundle("/* stale */")).toBe(false);
    expect(looksLikeHostBundle("")).toBe(false);
    expect(looksLikeHostBundle("console.log('not a bundle')")).toBe(false);
  });
});

describe("runView — reuses the cached bundle across invocations", () => {
  it("does not invoke the real builder on a second runView with an unchanged version", async () => {
    const build = vi.fn(async () => BUILT);

    const first = await runView(undefined, {
      cwd: cacheDir,
      log: () => {},
      buildBundle: build,
      cacheDir,
      rendererVersion: "9.9.9",
    });
    await first.close();

    const second = await runView(undefined, {
      cwd: cacheDir,
      log: () => {},
      buildBundle: build,
      cacheDir,
      rendererVersion: "9.9.9",
    });
    await second.close();

    expect(build).toHaveBeenCalledTimes(1);
  });
});
