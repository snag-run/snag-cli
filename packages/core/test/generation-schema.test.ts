import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  parseGeneration,
  generationSchema,
  generationSchemaNoNumericBounds,
  generationSchemaCode,
  generationSchemaCodeNoNumericBounds,
  flatGenerationSchema,
  normalizeFlatGeneration,
  coerceNodeIds,
  isCodeIntakeKind,
  scopePathsFromRef,
  sourceRefProblem,
} from "../src/index.js";

// The golden fixture lives in the spike and is read-only. Its { nodes, edges }
// analysis is exactly what the LLM produces under generationSchema.
const fixtureUrl = new URL(
  "../../../spikes/failure-map/failure-map.v1.json",
  import.meta.url,
);
const fixture = JSON.parse(readFileSync(fileURLToPath(fixtureUrl), "utf8")) as {
  nodes: unknown[];
  edges: unknown[];
};

const goldenGeneration = { nodes: fixture.nodes, edges: fixture.edges };

// A flat strict-surface node with every field present (failure fields null by
// default), so individual cases override only what they exercise.
function flatNode(over: Record<string, unknown>): Record<string, unknown> {
  return {
    id: "n",
    type: "step",
    label: "L",
    group: null,
    sourceRef: null,
    class: null,
    silent: null,
    handled: null,
    reviewWouldMiss: null,
    trigger: null,
    manifestation: null,
    suggestedFix: null,
    fixEffort: null,
    scores: null,
    ...over,
  };
}

describe("flatGenerationSchema + normalizeFlatGeneration — strict surface (#247)", () => {
  it("accepts the flat surface (no oneOf: a single node object, failure fields nullable)", () => {
    const flat = {
      nodes: [
        flatNode({ id: "s", type: "step", label: "Start" }),
        flatNode({ id: "t", type: "terminal", label: "Done" }),
      ],
      edges: [{ from: "s", to: "t", type: "happy", condition: null }],
    };
    expect(flatGenerationSchema.safeParse(flat).success).toBe(true);
  });

  it("projects flat → typed: flow nodes drop the null failure fields, failure nodes keep them", () => {
    const flat = {
      nodes: [
        flatNode({ id: "s", type: "step", label: "Start" }),
        flatNode({
          id: "f",
          type: "failure",
          label: "boom",
          class: "schema",
          silent: false,
          handled: false,
          reviewWouldMiss: true,
          trigger: "t",
          manifestation: "m",
          suggestedFix: "fix",
          scores: { severity: 3, frequency: 2, detection: 4 },
        }),
        flatNode({ id: "t", type: "terminal", label: "Done" }),
      ],
      edges: [
        { from: "s", to: "t", type: "happy", condition: null },
        { from: "s", to: "f", type: "failure", condition: null },
      ],
    };
    const gen = normalizeFlatGeneration(flat);
    const flow = gen.nodes.find((n) => n.id === "s")!;
    const failure = gen.nodes.find((n) => n.id === "f")!;
    // Flow node: no failure-only keys leaked through.
    expect(flow).not.toHaveProperty("scores");
    expect(flow).not.toHaveProperty("class");
    // Failure node: typed with its FMEA fields intact.
    expect(failure.type).toBe("failure");
    if (failure.type === "failure") {
      expect(failure.class).toBe("schema");
      expect(failure.scores).toEqual({ severity: 3, frequency: 2, detection: 4 });
    }
    // Null optionals are stripped, not carried as null.
    expect(gen.edges[0]).not.toHaveProperty("condition");
  });

  it("re-imposes the relaxed constraints: a failure node with null scores is rejected", () => {
    const flat = {
      nodes: [
        flatNode({ id: "s", type: "step", label: "Start" }),
        flatNode({
          id: "f",
          type: "failure",
          label: "boom",
          class: "schema",
          silent: false,
          handled: false,
          reviewWouldMiss: true,
          trigger: "t",
          manifestation: "m",
          suggestedFix: "fix",
          scores: null, // strict allowed null, normalize must reject it
        }),
      ],
      edges: [{ from: "s", to: "f", type: "failure", condition: null }],
    };
    expect(() => normalizeFlatGeneration(flat)).toThrow();
  });

  it("re-imposes the 1-5 score bounds dropped for strict", () => {
    const flat = {
      nodes: [
        flatNode({ id: "s", type: "step", label: "Start" }),
        flatNode({
          id: "f",
          type: "failure",
          label: "boom",
          class: "schema",
          silent: false,
          handled: false,
          reviewWouldMiss: true,
          trigger: "t",
          manifestation: "m",
          suggestedFix: "fix",
          scores: { severity: 9, frequency: 2, detection: 4 }, // 9 is out of 1-5
        }),
      ],
      edges: [{ from: "s", to: "f", type: "failure", condition: null }],
    };
    expect(() => normalizeFlatGeneration(flat)).toThrow();
  });
});

describe("generationSchema — golden fixture", () => {
  it("accepts the spike's { nodes, edges }", () => {
    const result = generationSchema.safeParse(goldenGeneration);
    expect(result.success).toBe(true);
  });

  it("parseGeneration returns the parsed analysis", () => {
    const parsed = parseGeneration(goldenGeneration);
    expect(parsed.nodes.length).toBe(fixture.nodes.length);
    expect(parsed.edges.length).toBe(fixture.edges.length);
  });

  it("strips the dropped categorical severity from failure nodes", () => {
    const parsed = parseGeneration(goldenGeneration);
    const failure = parsed.nodes.find((n) => n.type === "failure");
    expect(failure).toBeDefined();
    // categorical `severity` is dropped from the schema; scores.severity is
    // the single source of truth.
    expect((failure as Record<string, unknown>).severity).toBeUndefined();
    if (failure?.type === "failure") {
      expect(failure.scores.severity).toBeGreaterThanOrEqual(1);
      expect(failure.scores.severity).toBeLessThanOrEqual(5);
    }
  });
});

describe("generationSchema — flow nodes (discriminated union)", () => {
  it("accepts a minimal flow node", () => {
    const doc = {
      nodes: [
        { id: "a", type: "step", label: "A" },
        { id: "b", type: "terminal", label: "Done" },
      ],
      edges: [{ from: "a", to: "b", type: "happy" }],
    };
    expect(generationSchema.safeParse(doc).success).toBe(true);
  });

  it("rejects a node with an unknown type", () => {
    const doc = {
      nodes: [{ id: "a", type: "wormhole", label: "A" }],
      edges: [],
    };
    expect(generationSchema.safeParse(doc).success).toBe(false);
  });

  it("ACCEPTS a node id that violates the strict id pattern at generation (#280 — coerced later, not fatal)", () => {
    const doc = {
      nodes: [{ id: "Bad Id", type: "step", label: "A" }],
      edges: [],
    };
    // The strict ^[a-z0-9_]+$ form is enforced on the persisted document, not on
    // the generation surface — a malformed model id is repaired by
    // coerceNodeIds during assembly, never a whole-map reject.
    expect(generationSchema.safeParse(doc).success).toBe(true);
  });

  it("still rejects an empty node id at generation", () => {
    const doc = {
      nodes: [{ id: "", type: "step", label: "A" }],
      edges: [],
    };
    expect(generationSchema.safeParse(doc).success).toBe(false);
  });

  it("requires at least one node", () => {
    const doc = { nodes: [], edges: [] };
    expect(generationSchema.safeParse(doc).success).toBe(false);
  });
});

describe("generationSchema — failure node FMEA requirements", () => {
  const base = {
    id: "f_x",
    type: "failure" as const,
    label: "boom",
    class: "input",
    silent: false,
    handled: false,
    reviewWouldMiss: true,
    trigger: "t",
    manifestation: "m",
    suggestedFix: "fix",
    scores: { severity: 3, frequency: 2, detection: 4 },
  };

  it("accepts a complete failure node", () => {
    const doc = { nodes: [base], edges: [] };
    expect(generationSchema.safeParse(doc).success).toBe(true);
  });

  it("rejects a failure node missing the required class taxonomy (#56)", () => {
    const { class: _class, ...withoutClass } = base;
    void _class;
    const doc = { nodes: [withoutClass], edges: [] };
    expect(generationSchema.safeParse(doc).success).toBe(false);
  });

  it("rejects a failure node missing required FMEA fields", () => {
    const { scores: _scores, ...withoutScores } = base;
    void _scores;
    const doc = { nodes: [withoutScores], edges: [] };
    expect(generationSchema.safeParse(doc).success).toBe(false);
  });

  it("rejects a failure node with out-of-range scores", () => {
    const doc = {
      nodes: [{ ...base, scores: { severity: 6, frequency: 2, detection: 4 } }],
      edges: [],
    };
    expect(generationSchema.safeParse(doc).success).toBe(false);
  });

  it("rejects a failure node with a non-integer score", () => {
    const doc = {
      nodes: [{ ...base, scores: { severity: 3.5, frequency: 2, detection: 4 } }],
      edges: [],
    };
    expect(generationSchema.safeParse(doc).success).toBe(false);
  });
});

describe("generationSchemaNoNumericBounds — gateway-safe variant (#231)", () => {
  const base = {
    id: "f_x",
    type: "failure" as const,
    label: "boom",
    class: "input",
    silent: false,
    handled: false,
    reviewWouldMiss: true,
    trigger: "t",
    manifestation: "m",
    suggestedFix: "fix",
    scores: { severity: 3, frequency: 2, detection: 4 },
  };

  it("accepts the same golden fixture as the bounded schema", () => {
    expect(generationSchemaNoNumericBounds.safeParse(goldenGeneration).success).toBe(
      true,
    );
  });

  // The whole point: the JSON-Schema numeric bounds are gone (so AssemblyAI's
  // validator accepts it), but the 1-5 range is STILL enforced at parse time by
  // the `.refine()`, so nothing is lost downstream.
  it("still rejects out-of-range scores (range enforced via refine, not min/max)", () => {
    const doc = {
      nodes: [{ ...base, scores: { severity: 6, frequency: 2, detection: 4 } }],
      edges: [],
    };
    expect(generationSchemaNoNumericBounds.safeParse(doc).success).toBe(false);
  });

  it("still rejects a non-integer score", () => {
    const doc = {
      nodes: [{ ...base, scores: { severity: 3.5, frequency: 2, detection: 4 } }],
      edges: [],
    };
    expect(generationSchemaNoNumericBounds.safeParse(doc).success).toBe(false);
  });

  it("still enforces referential integrity (dangling edge)", () => {
    const doc = {
      nodes: [{ id: "a", type: "step", label: "A" }],
      edges: [{ from: "a", to: "ghost", type: "happy" }],
    };
    expect(generationSchemaNoNumericBounds.safeParse(doc).success).toBe(false);
  });
});

describe("generationSchemaCode — required sourceRef on failure nodes (#272)", () => {
  const failure = {
    id: "f_x",
    type: "failure" as const,
    label: "boom",
    class: "input",
    silent: false,
    handled: false,
    reviewWouldMiss: true,
    trigger: "t",
    manifestation: "m",
    suggestedFix: "fix",
    scores: { severity: 3, frequency: 2, detection: 4 },
  };

  it("accepts a failure node that cites a sourceRef", () => {
    const doc = {
      nodes: [{ ...failure, sourceRef: "worktree.go:110" }],
      edges: [],
    };
    expect(generationSchemaCode.safeParse(doc).success).toBe(true);
    expect(generationSchemaCodeNoNumericBounds.safeParse(doc).success).toBe(true);
  });

  it("REJECTS a failure node missing sourceRef (the #272 fix: compel emission)", () => {
    const doc = { nodes: [failure], edges: [] };
    expect(generationSchemaCode.safeParse(doc).success).toBe(false);
    expect(generationSchemaCodeNoNumericBounds.safeParse(doc).success).toBe(false);
  });

  it("REJECTS a failure node whose sourceRef is an empty string", () => {
    const doc = { nodes: [{ ...failure, sourceRef: "" }], edges: [] };
    expect(generationSchemaCode.safeParse(doc).success).toBe(false);
  });

  it("still accepts a FLOW node with no sourceRef (only failure nodes must cite)", () => {
    const doc = {
      nodes: [
        { id: "s", type: "step", label: "Start" },
        { id: "t", type: "terminal", label: "Done" },
      ],
      edges: [{ from: "s", to: "t", type: "happy" }],
    };
    expect(generationSchemaCode.safeParse(doc).success).toBe(true);
  });

  it("the DOC schema is unchanged: a failure node without sourceRef still passes", () => {
    const doc = { nodes: [failure], edges: [] };
    // The grounding requirement is code-intake-only — specs have no source line.
    expect(generationSchema.safeParse(doc).success).toBe(true);
    expect(generationSchemaNoNumericBounds.safeParse(doc).success).toBe(true);
  });
});

describe("code-intake sourceRef grounding helpers (#272)", () => {
  const scope = new Set(["worktree.go", "hooks/install.sh", "main.go"]);

  describe("isCodeIntakeKind", () => {
    it("is true for the code grains (module, capability)", () => {
      expect(isCodeIntakeKind("module")).toBe(true);
      expect(isCodeIntakeKind("capability")).toBe(true);
    });
    it("is false for spec kinds (document, process, pull_request)", () => {
      expect(isCodeIntakeKind("document")).toBe(false);
      expect(isCodeIntakeKind("process")).toBe(false);
      expect(isCodeIntakeKind("pull_request")).toBe(false);
    });
  });

  describe("scopePathsFromRef", () => {
    it("splits a comma-joined ref into trimmed paths", () => {
      expect(scopePathsFromRef("a.go, dir/b.go ,c.go")).toEqual(
        new Set(["a.go", "dir/b.go", "c.go"]),
      );
    });
    it("returns an empty set for an absent ref", () => {
      expect(scopePathsFromRef(undefined).size).toBe(0);
    });
  });

  describe("sourceRefProblem", () => {
    it("accepts a concrete in-scope file:line", () => {
      expect(sourceRefProblem("worktree.go:110", scope)).toBeNull();
    });
    it("accepts a nested path and a line range", () => {
      expect(sourceRefProblem("hooks/install.sh:5-9", scope)).toBeNull();
    });
    it("rejects an absent/empty ref", () => {
      expect(sourceRefProblem(undefined, scope)).toMatch(/file:line/);
      expect(sourceRefProblem("", scope)).toMatch(/file:line/);
      expect(sourceRefProblem("   ", scope)).toMatch(/file:line/);
    });
    it("rejects a non-line citation (no line number)", () => {
      expect(sourceRefProblem("worktree.go", scope)).toMatch(/file:line/);
      expect(sourceRefProblem("worktree.go:abc", scope)).toMatch(/line/);
    });
    it("rejects a path outside the analyzed scope", () => {
      expect(sourceRefProblem("secret.go:3", scope)).toMatch(/not in the analyzed scope/);
    });
    it("skips the scope check when scope is unknown (empty set), format still enforced", () => {
      const noScope = new Set<string>();
      expect(sourceRefProblem("anything.go:3", noScope)).toBeNull();
      expect(sourceRefProblem("anything.go", noScope)).toMatch(/file:line/);
    });
  });
});

describe("generationSchema — hard validation (superRefine)", () => {
  it("rejects duplicate node ids", () => {
    const doc = {
      nodes: [
        { id: "a", type: "step", label: "A" },
        { id: "a", type: "terminal", label: "A again" },
      ],
      edges: [],
    };
    const result = generationSchema.safeParse(doc);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(JSON.stringify(result.error.issues)).toMatch(/duplicate/i);
    }
  });

  it("rejects a dangling edge.from", () => {
    const doc = {
      nodes: [{ id: "a", type: "step", label: "A" }],
      edges: [{ from: "ghost", to: "a", type: "happy" }],
    };
    const result = generationSchema.safeParse(doc);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(JSON.stringify(result.error.issues)).toMatch(/ghost|edge|referenc/i);
    }
  });

  it("rejects a dangling edge.to", () => {
    const doc = {
      nodes: [{ id: "a", type: "step", label: "A" }],
      edges: [{ from: "a", to: "ghost", type: "happy" }],
    };
    expect(generationSchema.safeParse(doc).success).toBe(false);
  });
});

describe("coerceNodeIds (#280) — repair malformed ids, never reject", () => {
  it("slugifies a malformed id and rewrites edge endpoints to match", () => {
    const gen = parseGeneration({
      nodes: [
        { id: "worktree.go:18", type: "step", label: "A" },
        { id: "Fail-GitHang", type: "step", label: "B" },
      ],
      edges: [{ from: "worktree.go:18", to: "Fail-GitHang", type: "happy" }],
    });
    const out = coerceNodeIds(gen);
    expect(out.nodes.map((n) => n.id)).toEqual(["worktree_go_18", "fail_githang"]);
    // edges follow the same mapping — no dangling endpoints introduced
    expect(out.edges[0]).toMatchObject({
      from: "worktree_go_18",
      to: "fail_githang",
    });
    // the coerced map now satisfies the strict generation/document id contract
    expect(generationSchema.safeParse(out).success).toBe(true);
  });

  it("keeps distinct raw ids distinct when they slugify to the same value", () => {
    const gen = parseGeneration({
      nodes: [
        { id: "foo.bar", type: "step", label: "A" },
        { id: "foo-bar", type: "step", label: "B" },
      ],
      edges: [],
    });
    const ids = coerceNodeIds(gen).nodes.map((n) => n.id);
    expect(ids).toEqual(["foo_bar", "foo_bar_2"]);
    expect(new Set(ids).size).toBe(2);
  });

  it("falls back to 'node' for an all-punctuation id", () => {
    const gen = parseGeneration({
      nodes: [{ id: ":::", type: "step", label: "A" }],
      edges: [],
    });
    expect(coerceNodeIds(gen).nodes[0]!.id).toBe("node");
  });

  it("leaves already-canonical ids untouched", () => {
    const gen = parseGeneration({
      nodes: [
        { id: "start", type: "terminal", label: "A" },
        { id: "fail_x", type: "step", label: "B" },
      ],
      edges: [{ from: "start", to: "fail_x", type: "happy" }],
    });
    const out = coerceNodeIds(gen);
    expect(out.nodes.map((n) => n.id)).toEqual(["start", "fail_x"]);
    expect(out.edges[0]).toMatchObject({ from: "start", to: "fail_x" });
  });

  it("preserves an already-canonical id over a colliding malformed sibling, regardless of order", () => {
    // The canonical "foo_bar" must keep its id; the malformed "foo.bar" takes
    // the suffix — independent of which appears first in the node array.
    const idsFor = (nodeList: { id: string; type: string; label: string }[]) =>
      new Map(
        coerceNodeIds(
          parseGeneration({ nodes: nodeList, edges: [] }),
        ).nodes.map((n, i) => [nodeList[i]!.id, n.id]),
      );

    const a = idsFor([
      { id: "foo.bar", type: "step", label: "A" },
      { id: "foo_bar", type: "step", label: "B" },
    ]);
    const b = idsFor([
      { id: "foo_bar", type: "step", label: "A" },
      { id: "foo.bar", type: "step", label: "B" },
    ]);
    for (const m of [a, b]) {
      expect(m.get("foo_bar")).toBe("foo_bar"); // canonical preserved
      expect(m.get("foo.bar")).toBe("foo_bar_2"); // malformed bumped
    }
  });

  it("does NOT paper over a genuine duplicate id — equal raw ids stay equal so validation still trips", () => {
    // Built directly (parseGeneration would reject the dup up front) to exercise
    // coerceNodeIds' duplicate handling in isolation.
    const dup = {
      nodes: [
        { id: "Dup", type: "step" as const, label: "A" },
        { id: "Dup", type: "step" as const, label: "B" },
      ],
      edges: [],
    } as unknown as Parameters<typeof coerceNodeIds>[0];
    const out = coerceNodeIds(dup);
    expect(out.nodes.map((n) => n.id)).toEqual(["dup", "dup"]);
    // still a duplicate → downstream hard validation rejects it
    expect(generationSchema.safeParse(out).success).toBe(false);
  });
});
