import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { lintGeneration, parseGeneration } from "../src/index.js";

const fixtureUrl = new URL(
  "../../../spikes/failure-map/failure-map.v1.json",
  import.meta.url,
);
const fixture = JSON.parse(readFileSync(fileURLToPath(fixtureUrl), "utf8")) as {
  nodes: unknown[];
  edges: unknown[];
};

// Soft lint: warns, never rejects. Codes: orphan-failure, no-terminal-reach,
// unreachable-node (cli-v1.md "Validation guardrails — hard vs. soft").
describe("lintGeneration — soft warnings", () => {
  it("returns no warnings for the well-formed golden fixture", () => {
    const gen = parseGeneration({ nodes: fixture.nodes, edges: fixture.edges });
    const warnings = lintGeneration(gen);
    expect(warnings).toEqual([]);
  });

  it("flags an orphan failure node (no incoming edge)", () => {
    const gen = parseGeneration({
      nodes: [
        { id: "a", type: "step", label: "A" },
        { id: "t", type: "terminal", label: "Done" },
        {
          id: "f_orphan",
          type: "failure",
          label: "lonely",
          class: "schema",
          silent: false,
          handled: false,
          reviewWouldMiss: true,
          trigger: "t",
          manifestation: "m",
          suggestedFix: "fix",
          scores: { severity: 3, frequency: 2, detection: 4 },
        },
      ],
      edges: [{ from: "a", to: "t", type: "happy" }],
    });
    const warnings = lintGeneration(gen);
    expect(warnings.some((w) => w.code === "orphan-failure")).toBe(true);
  });

  it("flags a spine with no terminal reached on the happy path", () => {
    const gen = parseGeneration({
      nodes: [
        { id: "a", type: "step", label: "A" },
        { id: "b", type: "step", label: "B" },
      ],
      edges: [{ from: "a", to: "b", type: "happy" }],
    });
    const warnings = lintGeneration(gen);
    expect(warnings.some((w) => w.code === "no-terminal-reach")).toBe(true);
  });

  it("flags an unreachable node", () => {
    const gen = parseGeneration({
      nodes: [
        { id: "a", type: "step", label: "A" },
        { id: "t", type: "terminal", label: "Done" },
        { id: "island", type: "step", label: "Island" },
      ],
      edges: [{ from: "a", to: "t", type: "happy" }],
    });
    const warnings = lintGeneration(gen);
    expect(warnings.some((w) => w.code === "unreachable-node")).toBe(true);
  });

  it("flags degenerate duplicate spine nodes (repeated terminal #247)", () => {
    const gen = parseGeneration({
      nodes: [
        { id: "a", type: "step", label: "Start" },
        { id: "end1", type: "terminal", label: "Flow End" },
        { id: "end2", type: "terminal", label: "Flow End" },
        { id: "end3", type: "terminal", label: "flow end" },
      ],
      edges: [
        { from: "a", to: "end1", type: "happy" },
        { from: "a", to: "end2", type: "happy" },
        { from: "a", to: "end3", type: "happy" },
      ],
    });
    const dup = lintGeneration(gen).filter(
      (w) => w.code === "degenerate-duplicate",
    );
    // The three terminals collapse to ONE cluster (case-insensitive label match).
    expect(dup).toHaveLength(1);
    expect(dup[0]?.message).toContain("end1, end2, end3");
  });

  it("does not cluster same-label nodes of different type (#247)", () => {
    // `type` is part of the cluster key, so a `step` and a `terminal` that
    // happen to share a label are NOT degenerate duplicates.
    const gen = parseGeneration({
      nodes: [
        { id: "a", type: "step", label: "End" },
        { id: "t", type: "terminal", label: "End" },
      ],
      edges: [{ from: "a", to: "t", type: "happy" }],
    });
    expect(
      lintGeneration(gen).some((w) => w.code === "degenerate-duplicate"),
    ).toBe(false);
  });

  it("emits one warning per degenerate cluster (#247)", () => {
    const gen = parseGeneration({
      nodes: [
        { id: "a", type: "step", label: "Start" },
        { id: "s1", type: "step", label: "Process" },
        { id: "s2", type: "step", label: "process" },
        { id: "end1", type: "terminal", label: "Flow End" },
        { id: "end2", type: "terminal", label: "Flow End" },
      ],
      edges: [
        { from: "a", to: "s1", type: "happy" },
        { from: "a", to: "s2", type: "happy" },
        { from: "s1", to: "end1", type: "happy" },
        { from: "s2", to: "end2", type: "happy" },
      ],
    });
    const dup = lintGeneration(gen).filter(
      (w) => w.code === "degenerate-duplicate",
    );
    // Two distinct clusters — `step`/"process" and `terminal`/"flow end".
    expect(dup).toHaveLength(2);
  });

  it("does not flag many varied failure nodes (exhaustive FMEA is fine)", () => {
    const failure = (id: string, trigger: string) => ({
      id,
      type: "failure" as const,
      label: "boom",
      class: "schema",
      silent: false,
      handled: false,
      reviewWouldMiss: true,
      trigger,
      manifestation: "m",
      suggestedFix: "fix",
      scores: { severity: 3, frequency: 2, detection: 4 },
    });
    const gen = parseGeneration({
      nodes: [
        { id: "a", type: "step", label: "Start" },
        { id: "t", type: "terminal", label: "Done" },
        failure("f1", "t1"),
        failure("f2", "t2"),
        failure("f3", "t3"),
      ],
      edges: [
        { from: "a", to: "t", type: "happy" },
        { from: "a", to: "f1", type: "failure" },
        { from: "a", to: "f2", type: "failure" },
        { from: "a", to: "f3", type: "failure" },
      ],
    });
    expect(
      lintGeneration(gen).some((w) => w.code === "degenerate-duplicate"),
    ).toBe(false);
  });
});

describe("lintGeneration — code-intake sourceRef grounding (#272)", () => {
  // A connected failure node so the only thing under test is its sourceRef — no
  // orphan/unreachable noise.
  function genWith(sourceRef?: string) {
    return parseGeneration({
      nodes: [
        { id: "a", type: "step", label: "A" },
        { id: "t", type: "terminal", label: "Done" },
        {
          id: "f_x",
          type: "failure",
          label: "boom",
          class: "input",
          silent: false,
          handled: false,
          reviewWouldMiss: true,
          trigger: "t",
          manifestation: "m",
          suggestedFix: "fix",
          scores: { severity: 3, frequency: 2, detection: 4 },
          ...(sourceRef !== undefined ? { sourceRef } : {}),
        },
      ],
      edges: [
        { from: "a", to: "t", type: "happy" },
        { from: "a", to: "f_x", type: "failure" },
      ],
    });
  }
  const codeSubject = {
    kind: "capability" as const,
    title: "CLI",
    ref: "main.go, worktree.go",
  };

  it("warns on a code-map failure node with no sourceRef", () => {
    const w = lintGeneration(genWith(undefined), codeSubject);
    expect(w.some((x) => x.code === "uncited-code-failure" && x.nodeId === "f_x")).toBe(true);
  });

  it("warns on a sourceRef outside the analyzed scope", () => {
    const w = lintGeneration(genWith("other.go:3"), codeSubject);
    expect(w.some((x) => x.code === "uncited-code-failure")).toBe(true);
  });

  it("is clean for a valid in-scope file:line citation", () => {
    const w = lintGeneration(genWith("worktree.go:110"), codeSubject);
    expect(w.some((x) => x.code === "uncited-code-failure")).toBe(false);
  });

  it("never flags sourceRef on a spec subject (document)", () => {
    const specSubject = { kind: "document" as const, title: "Doc", ref: "prd.md" };
    const w = lintGeneration(genWith(undefined), specSubject);
    expect(w.some((x) => x.code === "uncited-code-failure")).toBe(false);
  });

  it("never flags sourceRef when no subject is supplied", () => {
    const w = lintGeneration(genWith(undefined));
    expect(w.some((x) => x.code === "uncited-code-failure")).toBe(false);
  });
});
