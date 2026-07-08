import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  capabilitySlug,
  capabilitySubjectKey,
  gitCheckIgnored,
  mapDirFor,
  mapFileFor,
  writeAtomic,
} from "../src/commands/map-store.js";

// The committed on-disk map store: flat-path addressing (#368/#352), the
// capability reserved namespace (ADR 0010), and the atomic write. Extracted from
// map.ts in #370 so the intake (`ingest`) and transport (`push`) share it without
// an import cycle.

describe("mapFileFor — one flat file per subject (#368)", () => {
  it("mirrors a document path to a single .json (no stamp, no folder)", () => {
    expect(mapFileFor("packages/auth/login.ts")).toBe(
      ".snag/maps/packages/auth/login.json",
    );
  });

  it("drops the source extension", () => {
    expect(mapFileFor("docs/prd/foo.md")).toBe(".snag/maps/docs/prd/foo.json");
  });

  it("normalizes a leading ./", () => {
    expect(mapFileFor("./docs/foo.md")).toBe(".snag/maps/docs/foo.json");
  });

  it("places a capability key under the @capability namespace", () => {
    expect(mapFileFor("@capability/map-reconciliation")).toBe(
      ".snag/maps/@capability/map-reconciliation.json",
    );
  });
});

describe("capabilitySlug — filesystem-safe folder segment", () => {
  it("lowercases + collapses non-alphanumerics to single dashes", () => {
    expect(capabilitySlug("User Authentication")).toBe("user-authentication");
    expect(capabilitySlug("a/b  c")).toBe("a-b-c");
  });

  it("trims leading/trailing separators and never escapes the folder", () => {
    const slug = capabilitySlug("  ../weird name!! ");
    expect(slug).toBe("weird-name");
    expect(slug).not.toContain("/");
    expect(slug).not.toContain("..");
  });

  it("falls back to a stable placeholder when the name slugs to nothing", () => {
    expect(capabilitySlug("!!!")).toBe("capability");
  });
});

describe("capabilitySubjectKey — reserved namespace (ADR 0010, #352)", () => {
  it("is the reserved prefix + the name slug", () => {
    expect(capabilitySubjectKey("User Authentication")).toBe(
      "@capability/user-authentication",
    );
  });

  it("is trim-invariant so map-write and push-read derive the same key", () => {
    expect(capabilitySubjectKey("  user   authentication ")).toBe(
      capabilitySubjectKey("user authentication"),
    );
  });

  it("cannot collide with a path subject that shares the slug", () => {
    // A capability named "src" and a real source file `src.ts` must land in
    // different on-disk trees — the reserved `@capability/` prefix is what keeps
    // them apart (the whole point of the namespace).
    const capabilityDir = mapDirFor(capabilitySubjectKey("src"));
    const pathDir = mapDirFor("src.ts");
    expect(capabilityDir).toBe(".snag/maps/@capability/src");
    expect(pathDir).toBe(".snag/maps/src");
    expect(capabilityDir).not.toBe(pathDir);
  });
});

describe("writeAtomic — durable write", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "snag-store-"));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("creates parent dirs and writes the exact contents", async () => {
    const out = join(root, "a/b/c.json");
    await writeAtomic(out, "hello\n");
    expect(readFileSync(out, "utf8")).toBe("hello\n");
  });

  it("leaves no .tmp debris behind on success", async () => {
    const { readdirSync } = await import("node:fs");
    const out = join(root, "map.json");
    await writeAtomic(out, "{}\n");
    expect(readdirSync(root).some((f) => f.endsWith(".tmp"))).toBe(false);
  });
});

describe("gitCheckIgnored — best-effort ignore probe", () => {
  it("returns null (never throws) outside a git repo", async () => {
    const root = mkdtempSync(join(tmpdir(), "snag-nogit-"));
    try {
      // A fresh temp dir isn't a git repo → git exits 128 → swallowed to null.
      expect(await gitCheckIgnored("anything.json", root)).toBe(null);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
