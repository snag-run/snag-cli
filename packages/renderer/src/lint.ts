// Browser-safe soft-lint for the viewer's map-status notice (#86).
//
// Soft-lint findings are a GENERATE-time artifact — engine/lint.ts runs them
// and they go to onWarn/logs; they are NOT persisted in the committed map
// document. So the viewer recomputes the structural checks over the rendered
// { nodes, edges } to surface them to a reader instead of leaving them
// logs-only (validation node `f_llm_soft_lint_hidden`).
//
// This is a deliberate, narrow re-implementation rather than an import: the
// browser bundle aliases @snag-run/engine to a single browser-safe module
// (host-bundle.ts) to keep the engine's Node-only GENERATE code out of the
// page, so engine.lintGeneration isn't reachable from browser-bundled code.
// Kept in lockstep with the structural checks in packages/engine/src/lint.ts
// (orphan-failure / no-terminal-reach / unreachable-node). The non-structural
// codes (oversize-document, gather-incomplete) can't be derived from
// { nodes, edges }; the gather-incomplete state is surfaced from
// meta.gatherStoppedAtCap instead.

import type { Edge, Node } from "@snag-run/core";

export type RenderLintCode =
  | "orphan-failure"
  | "no-terminal-reach"
  | "unreachable-node";

export interface RenderLintWarning {
  code: RenderLintCode;
  message: string;
  /** The node id the warning concerns, when applicable. */
  nodeId?: string;
}

/**
 * Recompute the structural soft-lint over a rendered analysis. Pure; returns an
 * empty array for a clean map and never throws on findings.
 */
export function lintAnalysis(input: {
  nodes: Node[];
  edges: Edge[];
}): RenderLintWarning[] {
  const { nodes, edges } = input;
  const warnings: RenderLintWarning[] = [];

  const incoming = new Map<string, number>();
  for (const node of nodes) incoming.set(node.id, 0);
  for (const edge of edges) {
    incoming.set(edge.to, (incoming.get(edge.to) ?? 0) + 1);
  }

  // Orphan failure node: a failure mode with no incoming edge.
  for (const node of nodes) {
    if (node.type === "failure" && (incoming.get(node.id) ?? 0) === 0) {
      warnings.push({
        code: "orphan-failure",
        message: `failure node '${node.id}' has no incoming edge`,
        nodeId: node.id,
      });
    }
  }

  // Happy-spine connectivity: following only `happy` edges from a root should
  // reach a terminal node. If no terminal is reachable, warn.
  const happyAdj = new Map<string, string[]>();
  for (const node of nodes) happyAdj.set(node.id, []);
  for (const edge of edges) {
    if (edge.type === "happy") happyAdj.get(edge.from)?.push(edge.to);
  }
  const hasHappyIncoming = new Set(
    edges.filter((e) => e.type === "happy").map((e) => e.to),
  );
  const spineRoots = nodes.filter(
    (n) => n.type !== "failure" && !hasHappyIncoming.has(n.id),
  );
  const terminalIds = new Set(
    nodes.filter((n) => n.type === "terminal").map((n) => n.id),
  );

  const reachesTerminal = (startId: string): boolean => {
    const stack = [startId];
    const visited = new Set<string>();
    while (stack.length > 0) {
      const id = stack.pop() as string;
      if (visited.has(id)) continue;
      visited.add(id);
      if (terminalIds.has(id)) return true;
      for (const next of happyAdj.get(id) ?? []) stack.push(next);
    }
    return false;
  };

  if (terminalIds.size === 0 || !spineRoots.some((r) => reachesTerminal(r.id))) {
    warnings.push({
      code: "no-terminal-reach",
      message: "the happy-path spine does not reach a terminal node",
    });
  }

  // Unreachable node: a non-failure node not reachable (over any edge type)
  // from a spine entry point (a flow node with an outgoing happy edge but no
  // incoming happy edge). Failure nodes are covered by orphan-failure above.
  const hasHappyOutgoing = new Set(
    edges.filter((e) => e.type === "happy").map((e) => e.from),
  );
  const spineEntries = spineRoots.filter((r) => hasHappyOutgoing.has(r.id));
  const adj = new Map<string, string[]>();
  for (const node of nodes) adj.set(node.id, []);
  for (const edge of edges) adj.get(edge.from)?.push(edge.to);
  const reachable = new Set<string>();
  const stack = spineEntries.map((r) => r.id);
  while (stack.length > 0) {
    const id = stack.pop() as string;
    if (reachable.has(id)) continue;
    reachable.add(id);
    for (const next of adj.get(id) ?? []) stack.push(next);
  }
  for (const node of nodes) {
    if (node.type === "failure") continue;
    if (!reachable.has(node.id)) {
      warnings.push({
        code: "unreachable-node",
        message: `node '${node.id}' is unreachable from the spine`,
        nodeId: node.id,
      });
    }
  }

  return warnings;
}
