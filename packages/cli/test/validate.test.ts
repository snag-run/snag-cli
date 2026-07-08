import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FailureMap } from "@snag-run/core";
import { runValidate } from "../src/commands/validate.js";
import { runMapCommand } from "../src/commands/map.js";

// A minimal-but-valid failure-map/v1 document — the same shape the engine emits
// and the CLI persists. Tests clone + mutate it to exercise the failure paths.
const validDoc: FailureMap = {
  schema: "failure-map/v1",
  subject: { kind: "document", ref: "docs/prd/foo.md", title: "Foo" },
  nodes: [
    { id: "a", type: "step", label: "A" },
    { id: "b", type: "terminal", label: "Done" },
  ],
  edges: [{ from: "a", to: "b", type: "happy" }],
  meta: {
    engineVersion: "0.0.0",
    generatedAt: "2026-06-23T00:00:00.000Z",
    adapter: "anthropic",
    model: "claude-sonnet-4-6",
    promptVersion: "v0",
    tokenUsage: { input: 1, output: 1, total: 2 },
  },
} as FailureMap;

/** A read seam that always returns `text`, ignoring the requested path. */
const reading = (text: string) => async () => text;

function captureSinks() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    log: (m: string) => out.push(m),
    error: (m: string) => err.push(m),
  };
}

describe("runValidate", () => {
  it("accepts a valid map and reports node/edge counts (exit 0)", async () => {
    const { out, err, log, error } = captureSinks();
    const code = await runValidate("map.json", {
      readFile: reading(JSON.stringify(validDoc)),
      log,
      error,
    });
    expect(code).toBe(0);
    expect(out.join("\n")).toContain("Valid Snag Map");
    expect(out.join("\n")).toContain("2 nodes");
    expect(out.join("\n")).toContain("1 edges");
    expect(err).toHaveLength(0);
  });

  it("rejects a schema-invalid map with a per-issue report (exit 1)", async () => {
    const { out, err, log, error } = captureSinks();
    const broken = { ...validDoc, schema: "nope" };
    const code = await runValidate("map.json", {
      readFile: reading(JSON.stringify(broken)),
      log,
      error,
    });
    expect(code).toBe(1);
    expect(err.join("\n")).toContain("Invalid Snag Map");
    expect(err.join("\n")).toContain("schema");
    expect(out).toHaveLength(0);
  });

  it("rejects an edge pointing at a missing node (referential integrity)", async () => {
    const { err, log, error } = captureSinks();
    const dangling = {
      ...validDoc,
      edges: [{ from: "a", to: "ghost", type: "happy" }],
    };
    const code = await runValidate("map.json", {
      readFile: reading(JSON.stringify(dangling)),
      log,
      error,
    });
    expect(code).toBe(1);
    expect(err.join("\n")).toContain("Invalid Snag Map");
  });

  it("rejects malformed JSON (exit 1)", async () => {
    const { err, log, error } = captureSinks();
    const code = await runValidate("map.json", {
      readFile: reading("{ not json"),
      log,
      error,
    });
    expect(code).toBe(1);
    expect(err.join("\n")).toContain("Could not parse");
  });

  it("surfaces an unreadable file as a clean error (exit 1)", async () => {
    const { err, log, error } = captureSinks();
    const code = await runValidate("missing.json", {
      readFile: async () => {
        throw new Error("ENOENT");
      },
      log,
      error,
    });
    expect(code).toBe(1);
    expect(err.join("\n")).toContain("Could not read");
  });

  it("prints usage on a missing file argument (exit 1)", async () => {
    const { err, log, error } = captureSinks();
    const code = await runValidate(undefined, { log, error });
    expect(code).toBe(1);
    expect(err.join("\n")).toContain("usage: snag map validate");
  });

  it("surfaces soft-lint warnings but still passes (exit 0)", async () => {
    const { out, err, log, error } = captureSinks();
    // An orphan failure node: a failure mode with no incoming edge.
    const withOrphan = {
      ...validDoc,
      nodes: [
        ...validDoc.nodes,
        {
          id: "f",
          type: "failure",
          label: "Boom",
          class: "data-integrity",
          silent: true,
          handled: false,
          reviewWouldMiss: true,
          trigger: "bad input",
          manifestation: "corrupt write",
          suggestedFix: "validate up front",
          scores: { severity: 3, frequency: 3, detection: 3 },
        },
      ],
    };
    const code = await runValidate("map.json", {
      readFile: reading(JSON.stringify(withOrphan)),
      log,
      error,
    });
    expect(code).toBe(0);
    expect(err.join("\n")).toContain("orphan-failure");
    expect(out.join("\n")).toContain("warning(s)");
  });
});

describe("snag map validate dispatch", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "snag-validate-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("routes `map validate <file>` through runMapCommand against a real file", async () => {
    const { out, log, error } = captureSinks();
    writeFileSync(join(root, "map.json"), JSON.stringify(validDoc));
    const code = await runMapCommand(["validate", "map.json"], {
      cwd: root,
      log,
      error,
    });
    expect(code).toBe(0);
    expect(out.join("\n")).toContain("Valid Snag Map");
  });
});
