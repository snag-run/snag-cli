// reconcile() — the OSS, embedding-free identity-carry pass (#305, ADR 0002).
//
// "Generation proposes, reconcile disposes": each `snag map` run mints fresh
// LLM ids, so a regenerated map of an unchanged subject would churn every node
// id (and, later, drop every carried verdict). reconcile() matches a freshly
// generated PROPOSAL against the committed PRIOR map and carries the prior node's
// id onto the matching proposal node, so the persisted artifact has a stable,
// low-churn history that git records as a small delta.
//
// This is the spine: exact-anchor carry only. Two layers, cheapest first:
//   0. byte-identical content fast-path — a prior/proposal pair whose semantic
//      `fingerprint` is identical AND unique on both sides. Rarely fires (the
//      model rewords every run) but free and certain when it does.
//   1. exact source-anchor — bucket both sides by normalized source anchor
//      (heading / symbol); a bucket holding exactly one mode on EACH side carries.
//
// Multi-mode / ambiguous buckets cannot be carried by the exact-anchor spine
// alone — when an anchor holds ≥2 modes on either side, which prior id continues
// which proposal node needs the embedding matcher, which is out of scope (the
// embedding/verdict layer is the backend, #308). Rather than guess (a wrong carry
// would corrupt a carried verdict) or silently drop, reconcile() orphan-and-flags
// such a bucket (#306): every proposal node in it is emitted `new` (fresh id),
// every prior node is emitted `removed` (a removal CANDIDATE, not a confirmed
// drop), and each (proposal × prior) cross-pair is recorded in `candidates` as a
// "may continue" annotation for the deferred human/embedding confirm step.
// The append-only, id-keyed discipline (ADR 0002) is honored by construction: a
// carry reuses a prior id, it never mutates one in place, and an uncertain match
// is never silently merged.

import {
  failureMapSchema,
  type FailureMap,
  type FailureNode,
  type Node,
} from "./schema.js";
import { anchorForRef, type AnchorVocab } from "./anchor.js";

/** A proposal node that reused a prior node's id. */
export interface CarriedNode {
  /** The prior id reused on the proposal node (the stable identity). */
  readonly priorId: string;
  /** The id the proposal originally minted for this node (replaced by `priorId`). */
  readonly proposalId: string;
  /** The normalized anchor the two matched on (`""` for a fingerprint fast-path
   * match, which does not depend on an anchor). */
  readonly anchor: string;
  /** Which layer produced the match. */
  readonly via: "fingerprint" | "anchor";
}

/** A "may continue" annotation for an ambiguous (multi-mode) anchor bucket: the
 * exact-anchor spine cannot tell whether `proposalId` continues `priorId`, so both
 * are surfaced (proposal as `new`, prior as `removed`) and this pair flags the
 * possible continuation for the deferred embedding/human confirm step (#308).
 * A candidate is NEVER an auto-carry — `proposalId` keeps its fresh id. */
export interface CandidateContinuation {
  /** The proposal node's freshly minted id (also present in {@link ReconcileDelta.new}). */
  readonly proposalId: string;
  /** The prior node it may continue (also present in {@link ReconcileDelta.removed}). */
  readonly priorId: string;
  /** The shared normalized anchor that put both in the same ambiguous bucket. */
  readonly anchor: string;
  /** A short human-readable reason the pair could not be auto-disambiguated. */
  readonly reason: string;
}

/** The structured outcome of a reconcile pass over failure nodes. The
 * carried/new/removed sets partition every failure node across the two maps;
 * `candidates` is an ADVISORY overlay (its proposal ids are a subset of `new`
 * and its prior ids a subset of `removed`) — it does not change the partition. */
export interface ReconcileDelta {
  /** Proposal nodes that reused a prior id (anchor- or fingerprint-matched). */
  readonly carried: readonly CarriedNode[];
  /** Proposal node ids with no prior match — kept as freshly minted. */
  readonly new: readonly string[];
  /** Prior node ids with no confident proposal match — removal candidates. A
   * prior node in an ambiguous bucket lands here AND is flagged in `candidates`. */
  readonly removed: readonly string[];
  /** "May continue" pairs from ambiguous (multi-mode) anchor buckets that the
   * exact-anchor spine could not auto-disambiguate — orphan-and-flag (#306). */
  readonly candidates: readonly CandidateContinuation[];
}

export interface ReconcileOptions {
  /** The closed source vocabulary the two maps' refs are normalized against. */
  readonly anchors: AnchorVocab;
}

function isFailure(node: Node): node is FailureNode {
  return node.type === "failure";
}

/** Index nodes by `fingerprint`, keeping ONLY fingerprints that occur exactly
 * once (a duplicate fingerprint is ambiguous — never use it to carry). Nodes
 * without a fingerprint are skipped. */
function uniqueByFingerprint(nodes: readonly FailureNode[]): Map<string, FailureNode> {
  const counts = new Map<string, number>();
  for (const node of nodes) {
    if (node.fingerprint) counts.set(node.fingerprint, (counts.get(node.fingerprint) ?? 0) + 1);
  }
  const index = new Map<string, FailureNode>();
  for (const node of nodes) {
    if (node.fingerprint && counts.get(node.fingerprint) === 1) index.set(node.fingerprint, node);
  }
  return index;
}

/** Bucket failure nodes by their normalized source anchor. Nodes that anchor to
 * nothing are dropped (they cannot carry — see anchor.ts). */
function bucketByAnchor(
  nodes: readonly FailureNode[],
  vocab: AnchorVocab,
): Map<string, FailureNode[]> {
  const buckets = new Map<string, FailureNode[]>();
  for (const node of nodes) {
    const anchor = anchorForRef(node.sourceRef, vocab);
    if (anchor === null) continue;
    const bucket = buckets.get(anchor);
    if (bucket) bucket.push(node);
    else buckets.set(anchor, [node]);
  }
  return buckets;
}

/** A short, human-readable explanation of why an anchor bucket could not be
 * auto-disambiguated, for {@link CandidateContinuation.reason}. */
function ambiguityReason(anchor: string, priorCount: number, proposalCount: number): string {
  const modes = (n: number): string => `${n} ${n === 1 ? "mode" : "modes"}`;
  return (
    `shares anchor '${anchor}' with ${modes(priorCount)} prior / ` +
    `${modes(proposalCount)} proposal — needs confirmation`
  );
}

/**
 * Reconcile a freshly generated `proposal` against the committed `prior` map,
 * matching failure nodes so an unchanged mode keeps its prior id. Pure: it reads
 * both maps + the supplied anchor vocabulary and returns a {@link ReconcileDelta}
 * — it does not mutate either map (apply the delta with {@link applyReconcile}).
 */
export function reconcile(
  prior: FailureMap,
  proposal: FailureMap,
  options: ReconcileOptions,
): ReconcileDelta {
  const priorFailures = prior.nodes.filter(isFailure);
  const proposalFailures = proposal.nodes.filter(isFailure);

  const carried: CarriedNode[] = [];
  const matchedPrior = new Set<string>();
  const matchedProposal = new Set<string>();

  // Layer 0: byte-identical fingerprint fast-path.
  const priorByFingerprint = uniqueByFingerprint(priorFailures);
  const proposalByFingerprint = uniqueByFingerprint(proposalFailures);
  for (const [fingerprint, priorNode] of priorByFingerprint) {
    const proposalNode = proposalByFingerprint.get(fingerprint);
    if (!proposalNode) continue;
    carried.push({
      priorId: priorNode.id,
      proposalId: proposalNode.id,
      anchor: "",
      via: "fingerprint",
    });
    matchedPrior.add(priorNode.id);
    matchedProposal.add(proposalNode.id);
  }

  // Layer 1: exact source-anchor, single mode on each side.
  const priorBuckets = bucketByAnchor(
    priorFailures.filter((n) => !matchedPrior.has(n.id)),
    options.anchors,
  );
  const proposalBuckets = bucketByAnchor(
    proposalFailures.filter((n) => !matchedProposal.has(n.id)),
    options.anchors,
  );
  // Layer 2: orphan-and-flag ambiguous buckets (#306). An anchor present on both
  // sides is either an unambiguous 1↔1 carry or a multi-mode bucket we cannot
  // disambiguate without embeddings. We record `candidates` for the latter but do
  // NOT mark its nodes matched, so they flow through to `new`/`removed` below: a
  // multi-mode prior node is a removal CANDIDATE (the candidate pairs are its
  // "might continue" signal), never a silent carry or silent drop.
  const candidates: CandidateContinuation[] = [];
  for (const [anchor, priorBucket] of priorBuckets) {
    const proposalBucket = proposalBuckets.get(anchor);
    if (!proposalBucket) continue;
    if (priorBucket.length === 1 && proposalBucket.length === 1) {
      // Unambiguous 1↔1 — the spine carries.
      const priorNode = priorBucket[0]!;
      const proposalNode = proposalBucket[0]!;
      carried.push({
        priorId: priorNode.id,
        proposalId: proposalNode.id,
        anchor,
        via: "anchor",
      });
      matchedPrior.add(priorNode.id);
      matchedProposal.add(proposalNode.id);
    } else {
      // Multi-mode — orphan-and-flag every cross-pair instead of guessing.
      const reason = ambiguityReason(anchor, priorBucket.length, proposalBucket.length);
      for (const proposalNode of proposalBucket) {
        for (const priorNode of priorBucket) {
          candidates.push({
            proposalId: proposalNode.id,
            priorId: priorNode.id,
            anchor,
            reason,
          });
        }
      }
    }
  }

  return {
    carried,
    new: proposalFailures.filter((n) => !matchedProposal.has(n.id)).map((n) => n.id),
    removed: priorFailures.filter((n) => !matchedPrior.has(n.id)).map((n) => n.id),
    candidates,
  };
}

/**
 * Apply a {@link ReconcileDelta} to the proposal map: rewrite every carried
 * node's id to the prior id it reused, and rewrite every edge endpoint with the
 * same mapping so references stay intact. The result is re-validated through
 * {@link failureMapSchema}, so an id collision or dangling edge introduced by the
 * carry surfaces as a hard error rather than a corrupt map. This is the map that
 * should be persisted — `proposal` is never mutated.
 */
export function applyReconcile(
  proposal: FailureMap,
  delta: ReconcileDelta,
): FailureMap {
  const rename = new Map<string, string>();
  for (const carried of delta.carried) rename.set(carried.proposalId, carried.priorId);

  const nodes = proposal.nodes.map((node) => {
    const renamed = rename.get(node.id);
    return renamed ? { ...node, id: renamed } : node;
  });
  const edges = proposal.edges.map((edge) => ({
    ...edge,
    from: rename.get(edge.from) ?? edge.from,
    to: rename.get(edge.to) ?? edge.to,
  }));

  return failureMapSchema.parse({ ...proposal, nodes, edges });
}
