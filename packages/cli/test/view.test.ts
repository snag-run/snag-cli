import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  listMaps,
  resolveMap,
  handleViewRequest,
  MAPS_DIR,
} from "../src/commands/view.js";

// `snag view` is a local read-only viewer server. These tests exercise the
// server's request handling and the committed-map discovery/resolution
// deterministically — no real browser, no real LLM. The HTTP layer is driven
// through a pure handler (method + url -> { status, contentType, body }); the
// browser bundle is injected as a seam so we never run esbuild here.

const FAKE_BUNDLE = "/* fake snag.js bundle */";

const fakeDoc = {
  schema: "failure-map/v1",
  subject: { kind: "document", ref: "docs/foo.md", title: "Foo" },
  nodes: [{ id: "a", type: "terminal", label: "Done" }],
  edges: [],
  meta: {},
};

let root: string;

function writeMap(rel: string, doc: unknown = fakeDoc): void {
  const abs = join(root, MAPS_DIR, rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, JSON.stringify(doc));
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "snag-view-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("listMaps — committed-map discovery", () => {
  it("returns an empty list when no maps are committed", () => {
    expect(listMaps(root)).toEqual([]);
  });

  it("finds committed maps as repo-relative .json paths under .snag/maps", () => {
    writeMap("docs/prd/foo.json");
    writeMap("bar.json");
    const maps = listMaps(root);
    expect(maps.sort()).toEqual([
      ".snag/maps/bar.json",
      ".snag/maps/docs/prd/foo.json",
    ]);
  });

  it("ignores non-json files under the maps dir", () => {
    writeMap("foo.json");
    writeFileSync(join(root, MAPS_DIR, "notes.txt"), "x");
    expect(listMaps(root)).toEqual([".snag/maps/foo.json"]);
  });
});

describe("resolveMap — selecting which map to view", () => {
  it("resolves a repo-relative path under .snag/maps to an absolute file", () => {
    writeMap("docs/foo.json");
    const abs = resolveMap(root, ".snag/maps/docs/foo.json");
    expect(abs).toBe(join(root, ".snag/maps/docs/foo.json"));
  });

  it("accepts a path already relative to the maps dir", () => {
    writeMap("docs/foo.json");
    expect(resolveMap(root, "docs/foo.json")).toBe(
      join(root, ".snag/maps/docs/foo.json"),
    );
  });

  it("returns null for a map that does not exist", () => {
    expect(resolveMap(root, "nope.json")).toBeNull();
  });

  it("refuses a path escaping the maps dir (no traversal)", () => {
    expect(resolveMap(root, "../../etc/passwd")).toBeNull();
  });

  it("refuses a symlinked map file in the maps tree (#162)", () => {
    // A committed map that is a symlink to an out-of-tree secret must not be
    // served, even though its lexical path stays inside .snag/maps.
    const secret = join(root, "secret.txt");
    writeFileSync(secret, "SECRET");
    mkdirSync(join(root, MAPS_DIR), { recursive: true });
    symlinkSync(secret, join(root, MAPS_DIR, "leak.json"));
    expect(resolveMap(root, "leak.json")).toBeNull();
  });

  it("refuses a map reached through a symlinked directory (#162)", () => {
    const outside = mkdtempSync(join(tmpdir(), "snag-outside-"));
    writeFileSync(join(outside, "foo.json"), JSON.stringify(fakeDoc));
    mkdirSync(join(root, MAPS_DIR), { recursive: true });
    symlinkSync(outside, join(root, MAPS_DIR, "docs"));
    expect(resolveMap(root, "docs/foo.json")).toBeNull();
    rmSync(outside, { recursive: true, force: true });
  });

  it("refuses a symlinked maps-tree root itself (#164)", () => {
    // The `.snag/maps` dir *itself* being a symlink must also be rejected — the
    // boundary is the repo root, so this maps-tree root is walked too.
    const outside = mkdtempSync(join(tmpdir(), "snag-outside-"));
    writeFileSync(join(outside, "foo.json"), JSON.stringify(fakeDoc));
    mkdirSync(join(root, ".snag"), { recursive: true });
    symlinkSync(outside, join(root, MAPS_DIR)); // .snag/maps -> outside
    expect(resolveMap(root, "foo.json")).toBeNull();
    rmSync(outside, { recursive: true, force: true });
  });
});

describe("handleViewRequest — the read-only server surface", () => {
  const deps = () => ({ root, bundle: FAKE_BUNDLE });

  it("serves the committed map JSON at /api/map?path=...", async () => {
    writeMap("docs/foo.json");
    const res = await handleViewRequest(
      { method: "GET", url: "/api/map?path=.snag/maps/docs/foo.json" },
      deps(),
    );
    expect(res.status).toBe(200);
    expect(res.contentType).toMatch(/application\/json/);
    expect(JSON.parse(res.body as string).schema).toBe("failure-map/v1");
  });

  it("404s a request for a non-existent map", async () => {
    const res = await handleViewRequest(
      { method: "GET", url: "/api/map?path=nope.json" },
      deps(),
    );
    expect(res.status).toBe(404);
  });

  it("serves the bundled browser entry at /snag.js as JS", async () => {
    const res = await handleViewRequest(
      { method: "GET", url: "/snag.js" },
      deps(),
    );
    expect(res.status).toBe(200);
    expect(res.contentType).toMatch(/javascript/);
    expect(res.body).toBe(FAKE_BUNDLE);
  });

  it("serves the host HTML page at / pointing the browser at a map", async () => {
    writeMap("docs/foo.json");
    const res = await handleViewRequest(
      { method: "GET", url: "/?path=.snag/maps/docs/foo.json" },
      deps(),
    );
    expect(res.status).toBe(200);
    expect(res.contentType).toMatch(/text\/html/);
    expect(res.body).toMatch(/<!DOCTYPE html>/i);
    // the page tells the browser entry which map to fetch
    expect(res.body).toContain("/api/map?path=");
  });

  it("lists committed maps at /api/maps", async () => {
    writeMap("a.json");
    writeMap("b.json");
    const res = await handleViewRequest(
      { method: "GET", url: "/api/maps" },
      deps(),
    );
    expect(res.status).toBe(200);
    const list = JSON.parse(res.body as string);
    expect(list.maps.sort()).toEqual([".snag/maps/a.json", ".snag/maps/b.json"]);
  });

  it("serves an index page at / when no map is selected", async () => {
    writeMap("a.json");
    const res = await handleViewRequest(
      { method: "GET", url: "/" },
      deps(),
    );
    expect(res.status).toBe(200);
    expect(res.contentType).toMatch(/text\/html/);
    expect(res.body).toContain(".snag/maps/a.json");
  });

  it("is read-only: rejects non-GET methods with 405", async () => {
    const res = await handleViewRequest(
      { method: "POST", url: "/api/map?path=.snag/maps/docs/foo.json" },
      deps(),
    );
    expect(res.status).toBe(405);
  });

  it("404s unknown routes", async () => {
    const res = await handleViewRequest(
      { method: "GET", url: "/secret" },
      deps(),
    );
    expect(res.status).toBe(404);
  });
});
