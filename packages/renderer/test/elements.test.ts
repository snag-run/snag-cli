import { describe, expect, it } from "vitest";
import { toElements, mapNode } from "../src/elements.js";
import { loadFixture } from "./fixture.js";

// The translation layer is the renderer's deterministic, headless-testable
// seam: failure-map/v1 document -> Cytoscape ElementDefinition[]. mount() is a
// thin wrapper over it, so the fidelity to the spike's encoding is asserted
// here (node/edge counts, derived severity band, silent/reviewWouldMiss flags,
// group/compound parenting) without needing a real Cytoscape render.

const doc = loadFixture();

const NODE_COUNT = doc.nodes.length; // 24 flow + failure nodes
const EDGE_COUNT = doc.edges.length;
const GROUP_COUNT = new Set(
  doc.nodes.map((n) => n.group).filter(Boolean),
).size;

describe("toElements (document -> Cytoscape elements)", () => {
  const els = toElements(doc);

  it("emits one element per node, per edge, and per distinct group", () => {
    expect(els).toHaveLength(NODE_COUNT + EDGE_COUNT + GROUP_COUNT);
  });

  it("emits a compound group node for each distinct group", () => {
    const groups = els.filter((e) => e.data.isGroup === "yes");
    expect(groups).toHaveLength(GROUP_COUNT);
    for (const g of groups) {
      expect(String(g.data.id)).toMatch(/^grp::/);
    }
  });

  it("parents each grouped node onto its compound group", () => {
    const boot = els.find((e) => e.data.id === "boot");
    expect(boot?.data.parent).toBe("grp::Boot & Identity");
  });

  it("translates edges with a stable id, source/target and etype", () => {
    const edge = els.find((e) => e.data.id === "boot__join");
    expect(edge?.data.source).toBe("boot");
    expect(edge?.data.target).toBe("join");
    expect(edge?.data.etype).toBe("happy");
  });

  it("carries the edge condition as the edge label", () => {
    const edge = els.find((e) => e.data.id === "validate__session");
    expect(edge?.data.elabel).toBe("ok");
  });

  it("tags the node kind from the failure-map node type", () => {
    const seal = els.find((e) => e.data.id === "seal");
    expect(seal?.data.kind).toBe("decision");
  });
});

describe("mapNode (severity band derived from scores.severity)", () => {
  const ttl = doc.nodes.find((n) => n.id === "f_boot_ttl");
  const reuse = doc.nodes.find((n) => n.id === "f_boot_reuse");
  const drain = doc.nodes.find((n) => n.id === "f_drain");
  const version = doc.nodes.find((n) => n.id === "f_version");

  it("derives critical from scores.severity 5", () => {
    expect(mapNode(ttl!).severity).toBe("critical");
  });

  it("derives medium from scores.severity 3", () => {
    expect(mapNode(reuse!).severity).toBe("medium");
    expect(mapNode(drain!).severity).toBe("medium");
  });

  it("derives low from scores.severity 2", () => {
    expect(mapNode(version!).severity).toBe("low");
  });

  it("does not read a categorical severity field off the node", () => {
    // The schema strips categorical severity; band must come from scores.
    const stripped = { ...ttl!, severity: "low" } as never;
    expect(mapNode(stripped).severity).toBe("critical");
  });

  it("computes RPN as severity * frequency * detection", () => {
    expect(mapNode(ttl!).rpn).toBe(5 * 2 * 5);
  });

  it("maps silent into a graph-style flag", () => {
    const m = mapNode(ttl!);
    expect(m.isSilent).toBe("yes");
  });

  it("keeps reviewWouldMiss as plain data (no headline surface, #114)", () => {
    // The boolean still flows through for the offline calibration meter, but
    // it no longer drives a graph-style flag (the purple-ring underlay was
    // removed), so there is no isMiss field any more.
    const m = mapNode(ttl!) as unknown as Record<string, unknown>;
    expect(m.reviewMiss).toBe(true);
    expect("isMiss" in m).toBe(false);
  });

  it("leaves flow nodes without a severity band", () => {
    const boot = doc.nodes.find((n) => n.id === "boot");
    expect(mapNode(boot!).severity).toBeNull();
  });
});
