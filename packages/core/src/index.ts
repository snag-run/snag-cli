// @snag-run/core — Snag Map deterministic core (the "stays" half of the engine
// split, ADR 0011). Browser-safe by construction: zod only, zero `node:`
// built-ins — enforced via tsconfig `types: []` (no node globals compile). The
// CLI and renderer depend on this; the archived engine leaves depend on it too.

export const CORE_PACKAGE = "@snag-run/core" as const;

export {
  // schemas
  failureMapSchema,
  generationSchema,
  generationSchemaNoNumericBounds,
  generationSchemaCode,
  generationSchemaCodeNoNumericBounds,
  flatGenerationSchema,
  nodeSchema,
  flowNodeSchema,
  failureNodeSchema,
  edgeSchema,
  scoresSchema,
  subjectSchema,
  metaSchema,
  HARNESSES,
  DEFAULT_HARNESS,
  SCHEMA_ID,
  // parse/validate fns
  parseGeneration,
  parseFailureMap,
  normalizeFlatGeneration,
  coerceNodeIds,
  // code-intake sourceRef grounding (#272)
  isCodeIntakeKind,
  scopePathsFromRef,
  sourceRefProblem,
} from "./schema.js";

export type {
  FailureMap,
  Generation,
  FlatGeneration,
  Node,
  FlowNode,
  FailureNode,
  Edge,
  Scores,
  Subject,
  Meta,
  Harness,
} from "./schema.js";

// reconcile() — exact-anchor identity carry (#305, ADR 0002). The OSS,
// embedding-free Layer-1 reconciliation: match a fresh proposal to the committed
// prior map so an unchanged failure mode keeps its id.
export { reconcile, applyReconcile } from "./reconcile.js";
export type {
  ReconcileDelta,
  ReconcileOptions,
  CarriedNode,
  CandidateContinuation,
} from "./reconcile.js";

// Source-anchor normalization (the Layer-1 match key for reconcile()).
export {
  tokenize,
  jaccard,
  extractHeadings,
  extractSymbols,
  normalizeDocAnchor,
  normalizeCodeAnchor,
  anchorForRef,
} from "./anchor.js";
export type { AnchorVocab, SymbolDef } from "./anchor.js";

export { severityBand, SEVERITY_BANDS } from "./severity.js";
export type { SeverityBand } from "./severity.js";

export { lintGeneration } from "./lint.js";
export type { LintWarning, LintCode } from "./lint.js";

// Harness logging seam (#45) — the structured, opt-in side-channel event the
// engine emits during a run; the type + no-op sink land in core (ADR 0011:
// parked, retire if unused post-extraction).
export { noopOnLog, summarizeToolArgs } from "./log.js";
export type { HarnessLogEvent, OnLogFn } from "./log.js";
