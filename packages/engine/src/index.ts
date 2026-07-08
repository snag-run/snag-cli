// @snag-run/engine — Snag Map GENERATE core (the "leaves" half of the split,
// ADR 0011). The LLM/agentic generation surface + the engine-only assembly
// modules (subject/envelope/fingerprint). The deterministic map machinery
// (schema/severity/anchor/lint/reconcile + the harness-log type) now lives in
// @snag-run/core; import those from there. Post-extraction this package is the
// one that moves to the archived repo (revive = unarchive + depend on core).

export const ENGINE_PACKAGE = "@snag-run/engine" as const;

export { assembleDocument } from "./envelope.js";
export type { AssembleInput } from "./envelope.js";

export { computeFingerprint, normalizeField } from "./fingerprint.js";

// Intake guards (#58) — pre-LLM checks reused by GENERATE.
export {
  decodeTextOrThrow,
  oversizeWarning,
  OVERSIZE_DOC_BYTES,
  MAX_REPLACEMENT_RATIO,
} from "./intake.js";

// GENERATE (#27) — doc -> validated failure-map/v1 document.
// generateFromCode (#62/#80) — gathered code -> the same validated document.
export {
  generate,
  generateFromCode,
  generateFromCapability,
  isReasoningModel,
  GenerateError,
  GATHER_STEP_CAP,
  MIN_GATHER_STEP_CAP,
  MAX_GATHER_STEP_CAP,
  clampGatherStepCap,
  ENGINE_VERSION,
  DEFAULT_ADAPTER,
  DEFAULT_MODEL,
  FALLBACK_MODEL,
  DEFAULT_API_URL,
  OPENAI_API_URL,
  OPENROUTER_API_URL,
  ANTHROPIC_API_KEY_ENV,
  OPENAI_API_KEY_ENV,
  OPENROUTER_API_KEY_ENV,
  SNAG_API_KEY_ENV,
  SNAG_API_URL_ENV,
  ANTHROPIC_API_URL_ENV,
  OPENAI_API_URL_ENV,
  OPENROUTER_API_URL_ENV,
  SNAG_MODEL_ENV,
  SNAG_ADAPTER_ENV,
  SNAG_TEMPERATURE_ENV,
  SNAG_MAX_OUTPUT_TOKENS_ENV,
  SNAG_PROVIDER_NAME_ENV,
  SNAG_HARNESS_ENV,
  SUPPORTED_ADAPTERS,
  resetStrictCapabilityCache,
} from "./generate.js";
export type {
  GenerateOptions,
  GenerateObjectFn,
  GenerateObjectLike,
  GenerateTextFn,
  GenerateTextLike,
  GenerateProviderOptions,
} from "./generate.js";

export {
  deriveSubject,
  deriveCodeSubject,
  deriveCapabilitySubject,
} from "./subject.js";

export {
  PROMPT_VERSION,
  GENERATE_SYSTEM_PROMPT_V1,
  buildGenerateUserPrompt,
} from "./prompt.js";

// Code-intake emit prompt (#62/#80) — reuses the spec FMEA framing with a
// gathered-code-context preamble; promptVersion namespaced via CODE_EMIT_PROMPT_VERSION.
export {
  CODE_EMIT_PROMPT_VERSION,
  CODE_EMIT_SYSTEM_PROMPT_V1,
  buildCodeEmitUserPrompt,
} from "./prompts/code.js";

// Code-intake GATHER/explore prompt (#62/#83) — drives phase-1 agentic
// exploration (generateText + the five read-only tools); versioned via EXPLORE_PROMPT_VERSION.
export {
  EXPLORE_PROMPT_VERSION,
  EXPLORE_SCOPED_PROMPT_VERSION,
  EXPLORE_SYSTEM_PROMPT_V1,
  EXPLORE_SCOPED_SYSTEM_PROMPT,
  buildExploreUserPrompt,
  buildDiscoverUserPrompt,
} from "./prompts/explore.js";

// Read-only agent tools (#62/#82) — the five guarded tools (read/grep/glob/
// git_diff/git_log) the agentic gather loop (#83) will hand the model. Defined
// + root-confined + result-capped here; no loop, no write/exec.
export {
  createAgentTools,
  AGENT_TOOL_NAMES,
  confinePath,
  ToolGuardError,
  capLines,
  capBytes,
  DEFAULT_MAX_LINES,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_MATCHES,
  runRead,
  runGrep,
  runGlob,
  runGitDiff,
  runGitLog,
} from "./tools/index.js";
export type {
  AgentTools,
  AgentToolsOptions,
  AgentToolName,
  CappedResult,
  ReadArgs,
  GrepArgs,
  GrepResult,
  GlobArgs,
  GlobResult,
  GitDiffArgs,
  GitLogArgs,
  GitResult,
} from "./tools/index.js";
