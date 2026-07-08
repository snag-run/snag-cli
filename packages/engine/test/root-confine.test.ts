import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { confinePath, ToolGuardError } from "../src/tools/index.js";

// The root-confinement guard is the load-bearing correctness guardrail for the
// read-only agent tools (#82 / cli-v1.md tool contract): every path arg is
// resolved against the analysis root and rejected if it escapes — `..`
// traversal, absolute escape, or a symlink that points outside the root.

describe("confinePath — accepts in-root paths", () => {
  let root: string;
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "snag-confine-ok-"));
    mkdirSync(join(root, "sub"), { recursive: true });
    writeFileSync(join(root, "a.txt"), "a");
    writeFileSync(join(root, "sub", "b.txt"), "b");
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("resolves a relative in-root path to its absolute form", () => {
    expect(confinePath(root, "a.txt")).toBe(resolve(root, "a.txt"));
    expect(confinePath(root, "sub/b.txt")).toBe(resolve(root, "sub", "b.txt"));
  });

  it("accepts the root itself (`.`)", () => {
    expect(confinePath(root, ".")).toBe(resolve(root));
  });

  it("accepts an absolute path that is inside the root", () => {
    const abs = join(root, "sub", "b.txt");
    expect(confinePath(root, abs)).toBe(resolve(abs));
  });

  it("accepts harmless interior `..` that stays in-root", () => {
    expect(confinePath(root, "sub/../a.txt")).toBe(resolve(root, "a.txt"));
  });
});

describe("confinePath — rejects escaping paths", () => {
  let root: string;
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "snag-confine-bad-"));
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("rejects `..` traversal above the root", () => {
    expect(() => confinePath(root, "../escape.txt")).toThrow(ToolGuardError);
  });

  it("rejects deep `..` traversal", () => {
    expect(() => confinePath(root, "sub/../../../etc/passwd")).toThrow(
      ToolGuardError,
    );
  });

  it("rejects an absolute path outside the root", () => {
    expect(() => confinePath(root, "/etc/passwd")).toThrow(ToolGuardError);
  });

  it("rejects a sibling whose prefix matches the root string", () => {
    // `${root}-sibling` shares the root as a string prefix but is NOT inside it;
    // a naive startsWith check would wrongly accept it.
    expect(() => confinePath(root, `${root}-sibling/x`)).toThrow(ToolGuardError);
  });

  it("the thrown guard error names the offending path", () => {
    expect(() => confinePath(root, "../x")).toThrow(/escape|outside|confine/i);
  });
});

describe("confinePath — rejects symlink escapes", () => {
  let base: string;
  let root: string;
  let outside: string;
  beforeAll(() => {
    base = mkdtempSync(join(tmpdir(), "snag-confine-sym-"));
    root = join(base, "root");
    outside = join(base, "outside");
    mkdirSync(root, { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "secret.txt"), "secret");
    // a symlink inside the root pointing OUT of the root
    symlinkSync(join(outside, "secret.txt"), join(root, "link.txt"));
    symlinkSync(outside, join(root, "linkdir"));
    // an in-root symlink (allowed)
    writeFileSync(join(root, "real.txt"), "real");
    symlinkSync(join(root, "real.txt"), join(root, "good-link.txt"));
    // a BROKEN symlink in-root whose target is outside the root and missing:
    // the guard must reject it even though realpath of the leaf fails.
    symlinkSync(join(outside, "does-not-exist.txt"), join(root, "broken.txt"));
  });
  // Tear down the whole temp tree (base), not just root, so `outside` and the
  // parent dir aren't leaked on every run.
  afterAll(() => rmSync(base, { recursive: true, force: true }));

  it("rejects a symlink file that resolves outside the root", () => {
    expect(() => confinePath(root, "link.txt")).toThrow(ToolGuardError);
  });

  it("rejects a path through a symlinked dir that escapes", () => {
    expect(() => confinePath(root, "linkdir/secret.txt")).toThrow(
      ToolGuardError,
    );
  });

  it("accepts an in-root symlink", () => {
    expect(confinePath(root, "good-link.txt")).toBe(
      resolve(root, "good-link.txt"),
    );
  });

  it("rejects a broken symlink whose (missing) target is outside the root", () => {
    expect(() => confinePath(root, "broken.txt")).toThrow(ToolGuardError);
  });
});
