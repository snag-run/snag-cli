import { describe, expect, it } from "vitest";
import { buildHostBundle } from "../src/host-bundle.js";

// buildHostBundle() bundles the browser entry (host.ts) and its deps (mount +
// cytoscape + dagre) into one self-contained script the CLI server serves at
// /snag.js. We don't run it in a real browser here (project posture: no
// real-browser e2e). We assert it builds to a non-trivial, self-contained
// bundle: it inlines cytoscape (so the page needs no CDN) and references the
// mount container the host page provides.

describe("buildHostBundle", () => {
  it("builds a self-contained browser bundle (cytoscape inlined, no bare imports)", async () => {
    const js = await buildHostBundle();
    expect(js.length).toBeGreaterThan(10_000);
    // cytoscape is inlined, not left as a bare import the browser can't resolve.
    expect(js).not.toMatch(/(^|\n)\s*import\s.+from\s+["']cytoscape["']/);
    expect(js.toLowerCase()).toContain("cytoscape");
  }, 30_000);

  it("references the mount container id from the host page", async () => {
    const js = await buildHostBundle();
    expect(js).toContain("snag-app");
  }, 30_000);

  it("caches the build (same string instance on repeat calls)", async () => {
    const a = await buildHostBundle();
    const b = await buildHostBundle();
    expect(a).toBe(b);
  }, 30_000);
});
