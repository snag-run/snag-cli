// Translation layer: a failure-map/v1 document (or its { nodes, edges }) ->
// Cytoscape ElementDefinition[] + the uniform RenderNode shape the graph,
// FMEA tables and detail panel all read. Lifted from the spike's mapNode /
// toElements, with one deliberate change required by #28: the categorical
// severity band is DERIVED from scores.severity (engine's severityBand), never
// read off a categorical `severity` field (the schema strips it).
//
// This module is pure and DOM-free — the renderer's deterministic, headless
// test seam. mount() is a thin wrapper over it.

import {
  severityBand,
  type Edge,
  type Node,
  type SeverityBand,
} from "@snag-run/core";

/** The minimal { nodes, edges } the translation layer needs. */
export interface MapInput {
  nodes: Node[];
  edges: Edge[];
}

/** Uniform per-node shape shared by graph styling, tables and the panel. */
export interface RenderNode {
  id: string;
  kind: Node["type"];
  label: string;
  parent: string | undefined;
  grp: string | null;
  /** Severity band derived from scores.severity; null for flow nodes. */
  severity: SeverityBand | null;
  /** Failure-mode taxonomy class (#56); null for flow nodes. Exposed for
   * grouping/coloring in the renderer. */
  cls: string | null;
  silent: boolean;
  handled: boolean;
  /** Kept as plain data only (#114): the headline "review would miss" surfaces
   * (purple ring, marquee toggle, badge, comparative copy) were demoted, but
   * the boolean stays recorded for the offline calibration meter. */
  reviewMiss: boolean;
  trigger: string;
  manifests: string;
  ref: string;
  suggestedFix: string;
  fixEffort: string | null;
  scores: { severity: number; frequency: number; detection: number } | null;
  rpn: number;
  /** Graph-data string flags (Cytoscape selectors match on strings). */
  isSilent: "yes" | "no";
  /** Flow step/decision a failure branches off (set during translation). */
  origin?: string;
}

/** A Cytoscape element definition (node or edge) with our data payload. */
export interface RenderElement {
  data: Record<string, unknown> & { id?: string };
}

const groupId = (group: string): string => `grp::${group}`;

/** RPN = severity * frequency * detection (0 when unscored / a flow node). */
export function rpnOf(node: Node): number {
  if (node.type !== "failure") return 0;
  const s = node.scores;
  return s.severity * s.frequency * s.detection;
}

/** Canonical failure-map/v1 node -> uniform RenderNode (band derived). */
export function mapNode(node: Node): RenderNode {
  const isFailure = node.type === "failure";
  const grp = node.group ? groupId(node.group) : null;
  return {
    id: node.id,
    kind: node.type,
    label: node.label,
    parent: grp ?? undefined,
    grp,
    severity: isFailure ? severityBand(node.scores.severity) : null,
    cls: isFailure ? node.class : null,
    silent: isFailure ? node.silent : false,
    handled: isFailure ? node.handled : false,
    reviewMiss: isFailure ? node.reviewWouldMiss : false,
    trigger: isFailure ? node.trigger : "",
    manifests: isFailure ? node.manifestation : "",
    ref: node.sourceRef ?? "",
    suggestedFix: isFailure ? node.suggestedFix : "",
    fixEffort: isFailure ? (node.fixEffort ?? null) : null,
    scores: isFailure ? node.scores : null,
    rpn: rpnOf(node),
    isSilent: isFailure && node.silent ? "yes" : "no",
  };
}

/** failure-map/v1 document/surface -> Cytoscape elements (groups, nodes, edges). */
export function toElements(doc: MapInput): RenderElement[] {
  const els: RenderElement[] = [];
  const groups = [
    ...new Set(doc.nodes.map((n) => n.group).filter((g): g is string => !!g)),
  ];
  for (const g of groups) {
    els.push({ data: { id: groupId(g), label: g, isGroup: "yes" } });
  }
  for (const n of doc.nodes) {
    els.push({ data: { ...mapNode(n) } });
  }
  for (const e of doc.edges) {
    els.push({
      data: {
        id: `${e.from}__${e.to}`,
        source: e.from,
        target: e.to,
        etype: e.type,
        elabel: e.condition ?? "",
      },
    });
  }
  return els;
}

/** The failure-mode RenderNodes, each annotated with its branch-off origin. */
export function failureRows(doc: MapInput): RenderNode[] {
  const labelById = new Map(
    doc.nodes.map((n) => [n.id, n.label.replace(/\n/g, " ")]),
  );
  const rows = doc.nodes
    .filter((n) => n.type === "failure")
    .map((n) => mapNode(n));
  const byId = new Map(rows.map((r) => [r.id, r]));
  for (const e of doc.edges) {
    if (e.type === "failure") {
      const row = byId.get(e.to);
      if (row) row.origin = labelById.get(e.from);
    }
  }
  return rows;
}
