import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { assembleDocument } from "../src/index.js";
import { failureMapSchema, parseFailureMap, type Meta } from "@snag-run/core";

const fixtureUrl = new URL(
  "../../../spikes/failure-map/failure-map.v1.json",
  import.meta.url,
);
const fixture = JSON.parse(readFileSync(fileURLToPath(fixtureUrl), "utf8")) as {
  subject: { kind: string; ref?: string; title: string };
  nodes: unknown[];
  edges: unknown[];
};

const meta: Meta = {
  engineVersion: "0.0.0",
  generatedAt: "2026-06-23T00:00:00.000Z",
  adapter: "anthropic",
  model: "claude-opus-4-8",
  promptVersion: "v0",
  tokenUsage: { input: 100, output: 200, total: 300 },
};

describe("assembleDocument — envelope + meta stamping", () => {
  it("wraps the golden { nodes, edges } into a valid failure-map/v1 document", () => {
    const doc = assembleDocument({
      generation: { nodes: fixture.nodes, edges: fixture.edges },
      subject: { kind: "document", ref: fixture.subject.ref, title: fixture.subject.title },
      meta,
    });
    const result = failureMapSchema.safeParse(doc);
    expect(result.success).toBe(true);
    expect(doc.schema).toBe("failure-map/v1");
    expect(doc.meta).toEqual(meta);
  });

  it("coerces malformed LLM node ids into a valid document (#280) instead of throwing", () => {
    const doc = assembleDocument({
      generation: {
        nodes: [
          { id: "worktree.go:18", type: "terminal", label: "Start" },
          { id: "Fail-Hang", type: "failure", label: "hang", class: "io", silent: false, handled: false, reviewWouldMiss: false, trigger: "t", manifestation: "m", suggestedFix: "f", scores: { severity: 4, frequency: 2, detection: 2 } },
        ],
        edges: [{ from: "worktree.go:18", to: "Fail-Hang", type: "failure" }],
      },
      subject: { kind: "module", ref: "worktree.go", title: "worktree.go" },
      meta,
    });
    // ids slugified, edge endpoints rewritten to match, whole document valid.
    expect(doc.nodes.map((n) => n.id)).toEqual(["worktree_go_18", "fail_hang"]);
    expect(doc.edges[0]).toMatchObject({ from: "worktree_go_18", to: "fail_hang" });
    expect(failureMapSchema.safeParse(doc).success).toBe(true);
  });
});

describe("failureMapSchema — full document", () => {
  const valid = {
    schema: "failure-map/v1" as const,
    subject: { kind: "document" as const, title: "T" },
    meta,
    nodes: [
      { id: "a", type: "step", label: "A" },
      { id: "b", type: "terminal", label: "Done" },
    ],
    edges: [{ from: "a", to: "b", type: "happy" }],
  };

  it("accepts a well-formed document", () => {
    expect(failureMapSchema.safeParse(valid).success).toBe(true);
  });

  it("accepts an optional meta.apiUrl when present", () => {
    const withApiUrl = {
      ...valid,
      meta: { ...meta, apiUrl: "https://api.anthropic.com/v1" },
    };
    const result = failureMapSchema.safeParse(withApiUrl);
    expect(result.success).toBe(true);
  });

  it("apiUrl is optional — a document without it still validates", () => {
    // `meta` (the shared fixture) has no apiUrl; the base `valid` doc must pass.
    expect("apiUrl" in meta).toBe(false);
    expect(failureMapSchema.safeParse(valid).success).toBe(true);
  });

  it("rejects a non-URL meta.apiUrl", () => {
    const bad = { ...valid, meta: { ...meta, apiUrl: "not-a-url" } };
    expect(failureMapSchema.safeParse(bad).success).toBe(false);
  });

  it("accepts each known meta.harness value, and is optional (#297)", () => {
    // Optional: the shared `meta` fixture omits harness, so the base doc passes.
    expect("harness" in meta).toBe(false);
    expect(failureMapSchema.safeParse(valid).success).toBe(true);
    for (const harness of ["snag", "claude-code", "codex"]) {
      expect(
        failureMapSchema.safeParse({ ...valid, meta: { ...meta, harness } })
          .success,
      ).toBe(true);
    }
  });

  it("rejects an unknown meta.harness — the skill self-check guard (#297)", () => {
    const bad = { ...valid, meta: { ...meta, harness: "cursor" } };
    expect(failureMapSchema.safeParse(bad).success).toBe(false);
  });

  it("parseFailureMap returns the typed document", () => {
    const doc = parseFailureMap(valid);
    expect(doc.schema).toBe("failure-map/v1");
  });

  it("rejects a wrong schema constant", () => {
    expect(
      failureMapSchema.safeParse({ ...valid, schema: "failure-map/v2" }).success,
    ).toBe(false);
  });

  it("rejects a missing meta envelope", () => {
    const { meta: _meta, ...withoutMeta } = valid;
    void _meta;
    expect(failureMapSchema.safeParse(withoutMeta).success).toBe(false);
  });

  it("rejects an incomplete tokenUsage", () => {
    const bad = {
      ...valid,
      meta: { ...meta, tokenUsage: { input: 1, output: 2 } },
    };
    expect(failureMapSchema.safeParse(bad).success).toBe(false);
  });

  it("rejects an unknown subject.kind", () => {
    expect(
      failureMapSchema.safeParse({
        ...valid,
        subject: { kind: "spreadsheet", title: "T" },
      }).success,
    ).toBe(false);
  });

  it("accepts the additive subject.kind members, incl. capability + process (#85)", () => {
    // The enum extension is additive — every prior kind still validates AND the
    // new cross-cutting grain (`capability`) + reserved intake (`process`) parse.
    for (const kind of [
      "document",
      "pull_request",
      "function",
      "module",
      "capability",
      "process",
    ]) {
      expect(
        failureMapSchema.safeParse({
          ...valid,
          subject: { kind, ref: "a.ts, b.ts", title: "T" },
        }).success,
      ).toBe(true);
    }
  });

  it("rejects a duplicate node id (hard validation carries into the document)", () => {
    const bad = {
      ...valid,
      nodes: [
        { id: "a", type: "step", label: "A" },
        { id: "a", type: "terminal", label: "dup" },
      ],
    };
    expect(failureMapSchema.safeParse(bad).success).toBe(false);
  });

  it("rejects a dangling edge (hard validation carries into the document)", () => {
    const bad = {
      ...valid,
      edges: [{ from: "a", to: "ghost", type: "happy" }],
    };
    expect(failureMapSchema.safeParse(bad).success).toBe(false);
  });

  it("rejects a malformed node id on the persisted document (#280 — strict contract kept here)", () => {
    const bad = {
      ...valid,
      nodes: [{ id: "Bad-Id", type: "step", label: "A" }, valid.nodes[1]],
      edges: [{ from: "Bad-Id", to: "b", type: "happy" }],
    };
    const result = failureMapSchema.safeParse(bad);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(JSON.stringify(result.error.issues)).toMatch(/a-z0-9_/);
    }
  });
});
