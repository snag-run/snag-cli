import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FailureMap } from "@snag-run/core";
import type { CheckIgnoredFn } from "../src/commands/map-store.js";
import { pathForSubject, runIngest } from "../src/commands/ingest.js";

// A minimal-but-valid failure-map/v1 document a harness/skill would emit. Ingest
// only persists what it reads, so a small fixture exercises the write/shape
// behavior without any generation. The `harness` provenance rides along untouched.
const emitted: FailureMap = {
  schema: "failure-map/v1",
  subject: { kind: "module", ref: "src/auth.ts", title: "Auth" },
  nodes: [
    { id: "a", type: "step", label: "A", sourceRef: "src/auth.ts:1" },
    { id: "b", type: "terminal", label: "Done" },
  ],
  edges: [{ from: "a", to: "b", type: "happy" }],
  meta: {
    engineVersion: "agent-skill",
    generatedAt: "2026-07-06T00:00:00.000Z",
    harness: "claude-code",
    adapter: "anthropic",
    model: "claude-opus-4-8",
    promptVersion: "skill:explore-v1+code-v1",
    tokenUsage: { input: 0, output: 0, total: 0 },
  },
} as FailureMap;

// The canonical flat-file path the fixture's `src/auth.ts` module subject lands at.
const OUT_AUTH = ".snag/maps/src/auth.json";

// Default git seam for tests: behaves like running outside a repo (git can't
// answer), so no ignore warning fires and nothing shells out to real git.
const noGit: CheckIgnoredFn = async () => null;

let root: string;

/** Write a JSON doc into the temp repo and return its relative arg path. */
function emit(doc: unknown, name = "emitted.json"): string {
  writeFileSync(join(root, name), JSON.stringify(doc, null, 2));
  return name;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "snag-ingest-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("pathForSubject — flat path from the map's own subject", () => {
  it("derives a path subject from subject.ref", () => {
    expect(pathForSubject({ kind: "module", ref: "src/auth.ts", title: "Auth" })).toEqual({
      file: ".snag/maps/src/auth.json",
    });
    expect(
      pathForSubject({ kind: "document", ref: "docs/prd/foo.md", title: "Foo" }),
    ).toEqual({ file: ".snag/maps/docs/prd/foo.json" });
  });

  it("derives a capability from its title, not its run-varying ref", () => {
    // A capability's `ref` is a discovered file set; the stable key is the slug
    // of its title, so both push and ingest address the same file.
    expect(
      pathForSubject({ kind: "capability", ref: "a.ts,b.ts", title: "Map Reconciliation" }),
    ).toEqual({ file: ".snag/maps/@capability/map-reconciliation.json" });
  });

  it("errors when a non-capability subject has no ref", () => {
    const out = pathForSubject({ kind: "module", title: "x" });
    expect("error" in out && out.error).toMatch(/subject\.ref is required/);
  });
});

describe("runIngest — happy path", () => {
  it("validates, derives the flat path, and atomic-writes it", async () => {
    const log = vi.fn();
    const code = await runIngest(emit(emitted), { cwd: root, checkIgnored: noGit, log });

    expect(code).toBe(0);
    expect(existsSync(join(root, OUT_AUTH))).toBe(true);
    expect(log).toHaveBeenCalledWith(`Ingested Snag Map: ${OUT_AUTH}`);

    // The persisted bytes are the ingested document (provenance carried as-is).
    const written = JSON.parse(readFileSync(join(root, OUT_AUTH), "utf8"));
    expect(written.meta.harness).toBe("claude-code");
    expect(written.subject.ref).toBe("src/auth.ts");
  });

  it("lands a capability at its reserved namespace path", async () => {
    const cap = {
      ...emitted,
      subject: { kind: "capability", ref: "a.ts,b.ts", title: "Map Reconciliation" },
    };
    const code = await runIngest(emit(cap), { cwd: root, checkIgnored: noGit, log: vi.fn() });
    expect(code).toBe(0);
    expect(existsSync(join(root, ".snag/maps/@capability/map-reconciliation.json"))).toBe(true);
  });
});

describe("runIngest — reconcile carries prior ids", () => {
  // A doc whose H2 headings are the closed anchor vocabulary reconcile keys on
  // (mirrors map.test.ts). The failure nodes' sourceRef tokens overlap a heading
  // so they anchor there and their ids carry.
  const DOC = "# Title\n\n## Authentication\n\nbody\n\n## Payment processing\n\nbody\n";
  const OUT_SPEC = ".snag/maps/spec.json";
  const fail = (id: string, sourceRef: string) =>
    ({
      id,
      type: "failure",
      label: "fails",
      sourceRef,
      class: "validation",
      silent: false,
      handled: false,
      reviewWouldMiss: false,
      trigger: "t",
      manifestation: "m",
      suggestedFix: "fix",
      scores: { severity: 3, frequency: 3, detection: 3 },
    }) as const;
  const docMap = (ids: [string, string]): FailureMap =>
    ({
      ...emitted,
      subject: { kind: "document", ref: "spec.md", title: "Spec" },
      nodes: [
        { id: "start", type: "step", label: "Start" },
        fail(ids[0], "authentication missing token"),
        fail(ids[1], "payment processing declined"),
      ],
      edges: [],
    }) as FailureMap;

  it("carries prior ids from the committed file when re-ingesting the subject", async () => {
    writeFileSync(join(root, "spec.md"), DOC);

    // First ingest seeds the committed prior at the flat path.
    await runIngest(emit(docMap(["prior_auth", "prior_pay"])), {
      cwd: root,
      checkIgnored: noGit,
      log: vi.fn(),
    });

    // Re-ingest the SAME subject with freshly re-minted ids (a new skill run).
    // Reconcile should carry the prior ids back onto the persisted map.
    const code = await runIngest(emit(docMap(["fresh_auth", "fresh_pay"])), {
      cwd: root,
      checkIgnored: noGit,
      log: vi.fn(),
    });
    expect(code).toBe(0);

    const written = JSON.parse(readFileSync(join(root, OUT_SPEC), "utf8"));
    const ids = written.nodes.map((n: { id: string }) => n.id);
    expect(ids).toContain("prior_auth");
    expect(ids).toContain("prior_pay");
    expect(ids).not.toContain("fresh_auth");
    expect(ids).not.toContain("fresh_pay");
  });

  it("writes the fresh document unchanged when no prior exists", async () => {
    writeFileSync(join(root, "spec.md"), DOC);
    const code = await runIngest(emit(docMap(["fresh_auth", "fresh_pay"])), {
      cwd: root,
      checkIgnored: noGit,
      log: vi.fn(),
    });
    expect(code).toBe(0);
    const ids = JSON.parse(readFileSync(join(root, OUT_SPEC), "utf8")).nodes.map(
      (n: { id: string }) => n.id,
    );
    expect(ids).toContain("fresh_auth");
  });
});

describe("runIngest — write-gate rejects malformed intake", () => {
  it("aborts a schema-invalid doc with a per-issue report and writes nothing", async () => {
    const error = vi.fn();
    const bad = { schema: "failure-map/v1", subject: { kind: "module", title: "x" } };
    const code = await runIngest(emit(bad, "bad.json"), {
      cwd: root,
      checkIgnored: noGit,
      error,
    });

    expect(code).toBe(1);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("Invalid Snag Map"));
    // Per-issue lines are surfaced (missing nodes/edges/meta).
    expect(error.mock.calls.some(([m]) => /nodes/.test(String(m)))).toBe(true);
    expect(existsSync(join(root, ".snag"))).toBe(false);
  });

  it("aborts on unparseable JSON", async () => {
    writeFileSync(join(root, "junk.json"), "{ not json");
    const error = vi.fn();
    const code = await runIngest("junk.json", { cwd: root, checkIgnored: noGit, error });
    expect(code).toBe(1);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("Could not parse"));
    expect(existsSync(join(root, ".snag"))).toBe(false);
  });

  it("errors (no write) on a missing input file", async () => {
    const error = vi.fn();
    const code = await runIngest("nope.json", { cwd: root, checkIgnored: noGit, error });
    expect(code).toBe(1);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("Could not read"));
  });

  it("prints usage on an empty arg", async () => {
    const error = vi.fn();
    const code = await runIngest("", { cwd: root, error });
    expect(code).toBe(1);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("usage: snag map ingest"));
  });
});

describe("runIngest — path confinement", () => {
  it("refuses a subject.ref that escapes the maps tree", async () => {
    const error = vi.fn();
    const evil = { ...emitted, subject: { kind: "module", ref: "../../etc/pwn.ts", title: "x" } };
    const code = await runIngest(emit(evil, "evil.json"), {
      cwd: root,
      checkIgnored: noGit,
      error,
    });
    expect(code).toBe(1);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("escapes .snag/maps"));
    expect(existsSync(join(root, "etc"))).toBe(false);
  });

  it("refuses to write through a symlinked maps component", async () => {
    // Pre-create `.snag/maps` as a symlink pointing outside the repo; the guard
    // must refuse rather than follow it (#162/#164).
    const outside = mkdtempSync(join(tmpdir(), "snag-outside-"));
    mkdirSync(join(root, ".snag"), { recursive: true });
    symlinkSync(outside, join(root, ".snag", "maps"));
    const error = vi.fn();
    const code = await runIngest(emit(emitted), { cwd: root, checkIgnored: noGit, error });
    expect(code).toBe(1);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("symlink"));
    rmSync(outside, { recursive: true, force: true });
  });
});

describe("runIngest — gitignore warning", () => {
  it("warns (non-fatally) when the written path is git-ignored", async () => {
    const checkIgnored: CheckIgnoredFn = vi.fn(async () => true);
    const error = vi.fn();
    const code = await runIngest(emit(emitted), { cwd: root, checkIgnored, error });
    expect(code).toBe(0); // still a success — the map was written
    expect(existsSync(join(root, OUT_AUTH))).toBe(true);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("git-ignored"));
  });
});
