import {
  coerceNodeIds,
  failureMapSchema,
  parseGeneration,
  SCHEMA_ID,
  type FailureMap,
  type Meta,
  type Node,
  type Subject,
} from "@snag-run/core";
import { computeFingerprint } from "./fingerprint.js";

export interface AssembleInput {
  /** The LLM-produced analysis ({ nodes, edges }). Validated on the way in. */
  generation: unknown;
  /** The subject envelope the engine derives (kind/ref/title). */
  subject: Subject;
  /** Engine-stamped provenance. */
  meta: Meta;
}

/**
 * Stamp a deterministic fingerprint on every failure node (ADR 0002 seam,
 * #78). Flow nodes pass through unchanged.
 */
function stampFingerprints(nodes: Node[]): Node[] {
  return nodes.map((node) =>
    node.type === "failure"
      ? { ...node, fingerprint: computeFingerprint(node) }
      : node,
  );
}

/**
 * Assemble the LLM's { nodes, edges } analysis into the full failure-map/v1
 * document: stamp `schema`, the `subject` envelope, `meta`, and failure-node
 * fingerprints, then validate the whole document. Mirrors the real engine
 * pipeline (cli-v1.md build order).
 */
export function assembleDocument(input: AssembleInput): FailureMap {
  // Repair LLM-emitted node ids to the canonical format (#280) before the
  // document's strict id check — a malformed id is slugified, not fatal.
  const generation = coerceNodeIds(parseGeneration(input.generation));
  return failureMapSchema.parse({
    schema: SCHEMA_ID,
    subject: input.subject,
    meta: input.meta,
    nodes: stampFingerprints(generation.nodes),
    edges: generation.edges,
  });
}
