import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runView, MAPS_DIR } from "../src/commands/view.js";

// Integration over Node's real http server (no browser, no esbuild): start the
// viewer with a fake bundle + temp repo root, then fetch its routes to prove
// the wiring serves the host page, the bundle, and the committed map — and
// stays read-only. The browser bundle is injected so esbuild never runs.

const FAKE_BUNDLE = "/* fake bundle */";
const fakeDoc = {
  schema: "failure-map/v1",
  subject: { kind: "document", ref: "docs/foo.md", title: "Foo" },
  nodes: [{ id: "a", type: "terminal", label: "Done" }],
  edges: [],
  meta: {},
};

let root: string;
let server: { url: string; close: () => Promise<void> };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "snag-view-srv-"));
  const abs = join(root, MAPS_DIR, "docs");
  mkdirSync(abs, { recursive: true });
  writeFileSync(join(abs, "foo.json"), JSON.stringify(fakeDoc));
});

afterEach(async () => {
  if (server) await server.close();
  rmSync(root, { recursive: true, force: true });
});

describe("runView — live read-only server", () => {
  it("listens on a localhost URL and serves the host page + bundle + map", async () => {
    server = await runView(".snag/maps/docs/foo.json", {
      cwd: root,
      log: () => {},
      buildBundle: async () => FAKE_BUNDLE,
      // Isolate the version-keyed bundle cache to this test's temp root: without
      // it, runView reads the shared OS tmpdir cache and a stale real bundle
      // there shadows FAKE_BUNDLE (test-isolation flake).
      cacheDir: root,
    });

    expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//);

    const page = await fetch(server.url);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toMatch(/text\/html/);
    expect(await page.text()).toMatch(/<!DOCTYPE html>/i);

    const base = new URL(server.url);
    const bundle = await fetch(`${base.origin}/snag.js`);
    expect(bundle.status).toBe(200);
    expect(await bundle.text()).toBe(FAKE_BUNDLE);

    const map = await fetch(
      `${base.origin}/api/map?path=${encodeURIComponent(".snag/maps/docs/foo.json")}`,
    );
    expect(map.status).toBe(200);
    expect((await map.json()).schema).toBe("failure-map/v1");
  });

  it("stays read-only: a POST is rejected (405)", async () => {
    server = await runView(undefined, {
      cwd: root,
      log: () => {},
      buildBundle: async () => FAKE_BUNDLE,
      cacheDir: root,
    });
    const base = new URL(server.url);
    const res = await fetch(`${base.origin}/api/map?path=.snag/maps/docs/foo.json`, {
      method: "POST",
    });
    expect(res.status).toBe(405);
  });
});
