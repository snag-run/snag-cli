import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  applyReconcile,
  extractHeadings,
  extractSymbols,
  parseFailureMap,
  reconcile,
  type AnchorVocab,
  type Edge,
  type FailureMap,
  type Meta,
} from "../src/index.js";

const dir = fileURLToPath(new URL("./fixtures/reconcile/", import.meta.url));
const fixtureText = (name: string): string => readFileSync(`${dir}${name}`, "utf8");
const fixtureMap = (name: string): FailureMap =>
  parseFailureMap(JSON.parse(fixtureText(name)) as unknown);

const META: Meta = {
  engineVersion: "0.0.0-test",
  generatedAt: "2026-06-30T00:00:00.000Z",
  adapter: "openai",
  model: "test",
  promptVersion: "test",
  tokenUsage: { input: 0, output: 0, total: 0 },
};

type FailureSeed = {
  id: string;
  sourceRef?: string;
  fingerprint?: string;
};

function buildMap(seeds: FailureSeed[], edges: Edge[] = []): FailureMap {
  const nodes = seeds.map((seed) => ({
    type: "failure" as const,
    label: `label ${seed.id}`,
    class: "c",
    silent: false,
    handled: false,
    reviewWouldMiss: false,
    trigger: "t",
    manifestation: "m",
    suggestedFix: "f",
    scores: { severity: 1, frequency: 1, detection: 1 },
    ...seed,
  }));
  return parseFailureMap({
    schema: "failure-map/v1",
    subject: { kind: "document", ref: "x.md", title: "X" },
    meta: META,
    nodes,
    edges,
  });
}

// ---------------------------------------------------------------------------
// Golden fixtures — the document cell (heading anchors)
// ---------------------------------------------------------------------------

describe("reconcile — document golden fixture", () => {
  const prior = fixtureMap("doc-prior.json");
  const proposal = fixtureMap("doc-proposal.json");
  const anchors: AnchorVocab = {
    kind: "headings",
    headings: extractHeadings(fixtureText("doc-source.md")),
  };

  const delta = reconcile(prior, proposal, { anchors });

  it("carries unchanged modes by anchor even when the prose is reworded", () => {
    // prior_gen/prop_gen and prior_intake/prop_intake have different wording
    // (different fingerprints) — only the normalized heading anchor matches them.
    expect([...delta.carried].sort((a, b) => a.priorId.localeCompare(b.priorId))).toEqual([
      { priorId: "prior_gen", proposalId: "prop_gen", anchor: "Generation", via: "anchor" },
      {
        priorId: "prior_intake",
        proposalId: "prop_intake",
        anchor: "Intake guards",
        via: "anchor",
      },
    ]);
  });

  it("flags a proposal-only mode as new and a prior-only mode as removed", () => {
    expect(delta.new).toEqual(["prop_persist"]);
    expect(delta.removed).toEqual(["prior_render"]);
  });
});

// ---------------------------------------------------------------------------
// Golden fixtures — the code cell (symbol anchors)
// ---------------------------------------------------------------------------

describe("reconcile — code golden fixture", () => {
  const prior = fixtureMap("code-prior.json");
  const proposal = fixtureMap("code-proposal.json");
  const anchors: AnchorVocab = {
    kind: "symbols",
    symbols: extractSymbols("code-source.ts", fixtureText("code-source.ts")),
  };

  const delta = reconcile(prior, proposal, { anchors });

  it("carries the unchanged mode by enclosing symbol", () => {
    expect(delta.carried).toEqual([
      {
        priorId: "prior_gather",
        proposalId: "prop_gather",
        anchor: "code-source.ts:gather",
        via: "anchor",
      },
    ]);
  });

  it("flags the new (persist) and removed (emit) modes", () => {
    expect(delta.new).toEqual(["prop_persist"]);
    expect(delta.removed).toEqual(["prior_emit"]);
  });
});

// ---------------------------------------------------------------------------
// Layer-1 keys on the anchor, NOT the content fingerprint
// ---------------------------------------------------------------------------

describe("reconcile — anchor over fingerprint", () => {
  const noVocab: AnchorVocab = { kind: "headings", headings: [] };

  it("uses the byte-identical fingerprint fast-path when content is unchanged", () => {
    const prior = buildMap([{ id: "a", fingerprint: "deadbeef" }]);
    const proposal = buildMap([{ id: "b", fingerprint: "deadbeef" }]);
    const delta = reconcile(prior, proposal, { anchors: noVocab });
    expect(delta.carried).toEqual([
      { priorId: "a", proposalId: "b", anchor: "", via: "fingerprint" },
    ]);
  });

  it("never carries on a duplicate (ambiguous) fingerprint", () => {
    const prior = buildMap([{ id: "a", fingerprint: "dup" }]);
    const proposal = buildMap([
      { id: "b", fingerprint: "dup" },
      { id: "c", fingerprint: "dup" },
    ]);
    const delta = reconcile(prior, proposal, { anchors: noVocab });
    expect(delta.carried).toEqual([]);
    expect(delta.new).toEqual(["b", "c"]);
    expect(delta.removed).toEqual(["a"]);
  });

  it("does NOT carry a multi-mode bucket (orphan-and-flags it, #306)", () => {
    const anchors: AnchorVocab = { kind: "headings", headings: ["Generation"] };
    const prior = buildMap([{ id: "p1", sourceRef: "Generation" }]);
    const proposal = buildMap([
      { id: "q1", sourceRef: "Generation: path A" },
      { id: "q2", sourceRef: "Generation: path B" },
    ]);
    const delta = reconcile(prior, proposal, { anchors });
    expect(delta.carried).toEqual([]);
    expect([...delta.new].sort()).toEqual(["q1", "q2"]);
    expect(delta.removed).toEqual(["p1"]);
    // The prior id is flagged as a candidate continuation for each proposal node,
    // never silently reused on either.
    expect(
      [...delta.candidates].sort((a, b) => a.proposalId.localeCompare(b.proposalId)),
    ).toEqual([
      {
        proposalId: "q1",
        priorId: "p1",
        anchor: "Generation",
        reason: "shares anchor 'Generation' with 1 mode prior / 2 modes proposal — needs confirmation",
      },
      {
        proposalId: "q2",
        priorId: "p1",
        anchor: "Generation",
        reason: "shares anchor 'Generation' with 1 mode prior / 2 modes proposal — needs confirmation",
      },
    ]);
  });
});

// ---------------------------------------------------------------------------
// Golden fixture — orphan-and-flag an ambiguous (multi-mode) bucket (#306)
// ---------------------------------------------------------------------------

describe("reconcile — multi-mode orphan-and-flag golden fixture", () => {
  const prior = fixtureMap("multimode-prior.json");
  const proposal = fixtureMap("multimode-proposal.json");
  const anchors: AnchorVocab = {
    kind: "headings",
    headings: extractHeadings(fixtureText("multimode-source.md")),
  };

  const delta = reconcile(prior, proposal, { anchors });

  it("still carries the unambiguous 1↔1 bucket alongside the ambiguous one", () => {
    // Persistence holds exactly one mode on each side — the spine carries it even
    // though the Generation bucket in the same map is ambiguous.
    expect(delta.carried).toEqual([
      {
        priorId: "prior_persist",
        proposalId: "prop_persist",
        anchor: "Persistence",
        via: "anchor",
      },
    ]);
  });

  it("orphan-and-flags the Generation bucket instead of cross-merging", () => {
    // Both Generation proposal modes are fresh `new` ids — none reused a prior id.
    expect([...delta.new].sort()).toEqual(["prop_gen_a", "prop_gen_b"]);
    // Both Generation prior modes are removal candidates (not silently dropped).
    expect([...delta.removed].sort()).toEqual(["prior_gen_schema", "prior_gen_timeout"]);
  });

  it("records every (proposal × prior) cross-pair as a candidate continuation", () => {
    const pairs = [...delta.candidates]
      .map((c) => `${c.proposalId}->${c.priorId}`)
      .sort();
    expect(pairs).toEqual([
      "prop_gen_a->prior_gen_schema",
      "prop_gen_a->prior_gen_timeout",
      "prop_gen_b->prior_gen_schema",
      "prop_gen_b->prior_gen_timeout",
    ]);
    // Every candidate anchors to Generation with a confirm-needed reason.
    for (const candidate of delta.candidates) {
      expect(candidate.anchor).toBe("Generation");
      expect(candidate.reason).toContain("needs confirmation");
    }
  });

  it("keeps candidates a strict overlay of new (proposal) and removed (prior)", () => {
    const newSet = new Set(delta.new);
    const removedSet = new Set(delta.removed);
    const carriedProposalIds = new Set(delta.carried.map((c) => c.proposalId));
    const carriedPriorIds = new Set(delta.carried.map((c) => c.priorId));
    for (const candidate of delta.candidates) {
      // A candidate proposal id is always a fresh `new` id, never carried.
      expect(newSet.has(candidate.proposalId)).toBe(true);
      expect(carriedProposalIds.has(candidate.proposalId)).toBe(false);
      // A candidate prior id is always a removal candidate, never carried.
      expect(removedSet.has(candidate.priorId)).toBe(true);
      expect(carriedPriorIds.has(candidate.priorId)).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// applyReconcile — id carry + edge rewrite, never mutate in place
// ---------------------------------------------------------------------------

describe("applyReconcile", () => {
  const anchors: AnchorVocab = { kind: "headings", headings: ["Generation", "Rendering"] };

  it("rewrites carried node ids and the edges that reference them", () => {
    const prior = buildMap([{ id: "stable_gen", sourceRef: "Generation" }]);
    const proposal = buildMap(
      [
        { id: "fresh_gen", sourceRef: "Generation" },
        { id: "fresh_render", sourceRef: "Rendering" },
      ],
      [{ from: "fresh_gen", to: "fresh_render", type: "failure" }],
    );

    const delta = reconcile(prior, proposal, { anchors });
    const reconciled = applyReconcile(proposal, delta);

    const ids = reconciled.nodes.map((n) => n.id).sort();
    expect(ids).toEqual(["fresh_render", "stable_gen"]); // fresh_gen → stable_gen
    expect(reconciled.edges).toEqual([
      { from: "stable_gen", to: "fresh_render", type: "failure" },
    ]);
  });

  it("does not mutate the input proposal map", () => {
    const prior = buildMap([{ id: "stable_gen", sourceRef: "Generation" }]);
    const proposal = buildMap([{ id: "fresh_gen", sourceRef: "Generation" }]);
    const delta = reconcile(prior, proposal, { anchors });
    applyReconcile(proposal, delta);
    expect(proposal.nodes[0]!.id).toBe("fresh_gen");
  });
});
