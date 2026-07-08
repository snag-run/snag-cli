import {
  isCodeIntakeKind,
  scopePathsFromRef,
  sourceRefProblem,
  type Generation,
  type Subject,
} from "./schema.js";

// Soft lint — warn + log, never reject (cli-v1.md "Validation guardrails —
// hard vs. soft"). All findings here are renderable; the human reviewer
// catches them in a dogfooding v1, and the warning rate is the GENERATE-prompt
// quality signal.

export type LintCode =
  | "orphan-failure"
  | "no-terminal-reach"
  | "unreachable-node"
  // Intake guard (#58), not a generation finding: the source document is large
  // enough to risk silent context-window truncation. Emitted via onWarn before
  // the model call; never fatal.
  | "oversize-document"
  // Gather-loop liveness (#83), not a generation finding: the agentic gather
  // loop hit its hard step ceiling without converging, so the emitted map was
  // produced from possibly-incomplete context. Emitted via onWarn; never fatal.
  | "gather-incomplete"
  // Temperature guard (#173), not a generation finding: an explicit
  // `--temperature` was requested for an OpenAI reasoning model (gpt-5.x /
  // o-series), which rejects the param — so the engine omitted it. Emitted via
  // onWarn; never fatal (the run proceeds with no temperature).
  | "temperature-ignored"
  // Degenerate over-generation guard (#247): two or more non-failure (spine)
  // nodes share the same type + label — repeated `start` / `end` / `Flow End`
  // nodes are the signature of a model looping instead of stopping (seen on the
  // AssemblyAI gateway where claude-sonnet-4-6 emitted 286 nodes for a trivial
  // flow). A soft signal only — it flags the junk loudly rather than silently
  // emitting it; it never touches failure-node volume (an exhaustive FMEA is
  // expected to have many, varied failure nodes) or the binding prompt.
  | "degenerate-duplicate"
  // Ungrounded failure node on a CODE map (#272): a `module`/`capability` failure
  // node whose `sourceRef` is missing or not a valid in-scope `file:line` — the
  // signature of a speculative "false-unaddressed" mode the model invented without
  // anchoring to the code it read (#131). Soft only: the code-v2 prompt requests a
  // citation; this flags a miss rather than rejecting the map (hard gating proved
  // too brittle to generate). Only emitted for code intakes — spec maps have no
  // source line to cite, so their failure nodes are never flagged.
  | "uncited-code-failure";

export interface LintWarning {
  code: LintCode;
  message: string;
  /** The node id the warning concerns, when applicable. */
  nodeId?: string;
}

/**
 * Run the soft lint checks over a generation analysis. Returns warnings;
 * an empty array means clean. Never throws on lint findings.
 *
 * `subject` is optional: when it is a code intake (`module`/`capability`), each
 * failure node is additionally checked for a valid in-scope `file:line` sourceRef
 * (#272) and an `uncited-code-failure` warning is emitted for any that lack one.
 * Omitted/spec subjects skip that check entirely.
 */
export function lintGeneration(
  generation: Generation,
  subject?: Subject,
): LintWarning[] {
  const { nodes, edges } = generation;
  const warnings: LintWarning[] = [];

  const incoming = new Map<string, number>();
  for (const node of nodes) incoming.set(node.id, 0);
  for (const edge of edges) {
    incoming.set(edge.to, (incoming.get(edge.to) ?? 0) + 1);
  }

  // Orphan failure node: a failure mode with no incoming edge — it branches
  // off nothing on the map.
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
  // from a spine entry point. A spine entry is a flow node that *starts* the
  // happy path — it has an outgoing happy edge but no incoming happy edge — so
  // a wholly disconnected island is not itself treated as a root.
  // (Failure nodes are covered by orphan-failure above.)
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

  // Degenerate duplicates (#247): cluster the non-failure (spine) nodes by
  // normalized type + label. A cluster of two or more is the signature of
  // degenerate over-generation — the model emitting repeated `start` / `end` /
  // `Flow End` nodes (distinct ids, identical meaning) instead of stopping. One
  // warning per cluster, naming the type/label and count, so a junk map is
  // flagged loudly rather than silently emitted. Failure nodes are deliberately
  // excluded: an exhaustive FMEA is expected to carry many, varied failure modes.
  const spineClusters = new Map<
    string,
    { type: string; label: string; ids: string[] }
  >();
  for (const node of nodes) {
    if (node.type === "failure") continue;
    const key = `${node.type} ${node.label.trim().toLowerCase()}`;
    const cluster = spineClusters.get(key);
    if (cluster) cluster.ids.push(node.id);
    else {
      spineClusters.set(key, {
        type: node.type,
        label: node.label,
        ids: [node.id],
      });
    }
  }
  for (const { type, label, ids } of spineClusters.values()) {
    if (ids.length < 2) continue;
    warnings.push({
      code: "degenerate-duplicate",
      message:
        `${ids.length} '${type}' nodes share the label ` +
        `'${label}' (ids: ${ids.join(", ")}) — likely degenerate ` +
        `over-generation; the map may be junk`,
      nodeId: ids[0],
    });
  }

  // Ungrounded failure nodes on a code map (#272): for a `module`/`capability`
  // intake, every failure node should cite the `file:line` that produces it.
  // Flag any whose sourceRef is missing or not a valid in-scope citation — the
  // speculative-garbage signal — using the discovered scope (`subject.ref`) as the
  // path allow-list. Spec/absent subjects are skipped (no source to cite).
  if (subject && isCodeIntakeKind(subject.kind)) {
    const scopePaths = scopePathsFromRef(subject.ref);
    for (const node of nodes) {
      if (node.type !== "failure") continue;
      const problem = sourceRefProblem(node.sourceRef, scopePaths);
      if (problem) {
        warnings.push({
          code: "uncited-code-failure",
          message: `failure node '${node.id}': ${problem}`,
          nodeId: node.id,
        });
      }
    }
  }

  return warnings;
}
