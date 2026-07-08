import { readFile } from "node:fs/promises";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAI } from "@ai-sdk/openai";
import {
  generateObject as aiGenerateObject,
  generateText as aiGenerateText,
  stepCountIs,
  APICallError,
  NoObjectGeneratedError,
  JSONParseError,
  type JSONValue,
  type LanguageModel,
  type StopCondition,
  type ToolSet,
} from "ai";
import { createAgentTools } from "./tools/index.js";
import { assembleDocument } from "./envelope.js";
import { decodeTextOrThrow, oversizeWarning } from "./intake.js";
import {
  buildGenerateUserPrompt,
  GENERATE_SYSTEM_PROMPT_V1,
  PROMPT_VERSION,
} from "./prompt.js";
import {
  buildCodeEmitUserPrompt,
  CODE_EMIT_PROMPT_VERSION,
  CODE_EMIT_SYSTEM_PROMPT_V1,
} from "./prompts/code.js";
import {
  buildDiscoverUserPrompt,
  buildExploreUserPrompt,
  EXPLORE_PROMPT_VERSION,
  EXPLORE_SCOPED_PROMPT_VERSION,
  EXPLORE_SCOPED_SYSTEM_PROMPT,
  EXPLORE_SYSTEM_PROMPT_V1,
} from "./prompts/explore.js";
import {
  DEFAULT_HARNESS,
  flatGenerationSchema,
  generationSchema,
  generationSchemaCode,
  generationSchemaCodeNoNumericBounds,
  generationSchemaNoNumericBounds,
  HARNESSES,
  isCodeIntakeKind,
  lintGeneration,
  noopOnLog,
  normalizeFlatGeneration,
  summarizeToolArgs,
  type FailureMap,
  type Harness,
  type HarnessLogEvent,
  type LintWarning,
  type Meta,
  type OnLogFn,
  type Subject,
} from "@snag-run/core";
import {
  deriveCapabilitySubject,
  deriveCodeSubject,
  deriveSubject,
} from "./subject.js";

// GENERATE (#27) — doc -> validated failure-map/v1 document.
// generateFromCode (#62/#80) — the agentic code-intake entry point: gathered
// code -> the SAME validated document. Both entry points share one resolution
// site (`resolveConfig`) and one validated emit tail (`runEmit`); they differ
// only in their front half (read a doc vs. read supplied code). The agentic path
// is a *front-end* to this engine, not a fork (cli-v1.md).
//
// The LLM call is behind a single injectable seam (`generateObjectFn`) so the
// engine is unit-testable without a live key: tests pass a fake that returns a
// fixture { nodes, edges } (or throws), exercising envelope assembly, meta
// stamping, retry/error surfacing, and soft-lint logging deterministically. The
// real end-to-end call against a provider key is gated on the maintainer.

/** Engine version stamped into `meta.engineVersion`. */
export const ENGINE_VERSION = "0.0.0" as const;

/** Default adapter when none is configured. snag routes to anthropic + openai;
 * other adapters (Bedrock, …) are tracked in #40. */
export const DEFAULT_ADAPTER = "anthropic" as const;
/** Sonnet 4.6 default (anthropic) — kept cheap during the discovery/iteration
 * phase. (cli-v1.md prescribes Opus 4.8 default; revisit once the map is
 * validated.) */
export const DEFAULT_MODEL = "claude-sonnet-4-6" as const;
/** Opus 4.8 escalation — suggested in the error when generation can't produce a
 * valid map after retries (advice only; never auto-invoked). */
export const FALLBACK_MODEL = "claude-opus-4-8" as const;
/** AI SDK default Anthropic base URL; the anthropic provider default for `apiUrl`. */
export const DEFAULT_API_URL = "https://api.anthropic.com/v1" as const;
/** AI SDK default OpenAI base URL; the openai provider default for `apiUrl`. */
export const OPENAI_API_URL = "https://api.openai.com/v1" as const;
/** OpenRouter base URL; OpenRouter is OpenAI-compatible so reuses the openai provider. */
export const OPENROUTER_API_URL = "https://openrouter.ai/api/v1" as const;
const DEFAULT_MAX_RETRIES = 2;
/** Default explicit `maxOutputTokens` sent on every generation (#234). The AI SDK
 * only sends `max_tokens` when we pass `maxOutputTokens`; omitting it lets an
 * OpenAI-compatible gateway (AssemblyAI) apply a tiny 1000-token cap that
 * truncates our FMEA mid-JSON → `NoObjectGeneratedError`. Default high so a full
 * map fits; lower it via opts/env only if you mean to. */
const DEFAULT_MAX_OUTPUT_TOKENS = 16000;

/**
 * Does this model id name an OpenAI *reasoning* family (gpt-5.x, o-series)?
 *
 * Reasoning models REJECT an explicit `temperature` param — the call fails
 * outright (regression from #76, which added `temperature: 1` to stabilise
 * non-reasoning sampling; it broke a real openai/gpt-5.4-mini run). So we omit
 * `temperature` for these families and keep it for everything else.
 *
 * Pattern-matched (not a hard-coded version list) and provider-prefix tolerant:
 * the bare openai form (`gpt-5.4-mini`) and the openrouter-prefixed form
 * (`openai/gpt-5.4-mini`, `openai/o3`) both resolve the same. The trailing
 * segment is matched so an unrelated vendor's `o3-…` won't false-positive.
 */
export function isReasoningModel(modelId: string): boolean {
  // Last path segment — strips any provider prefix (openrouter et al.).
  const id = modelId.toLowerCase().split("/").pop() ?? "";
  // gpt-5, gpt-5.4-mini, … (gpt-4.x and earlier take temperature, so anchor on 5+).
  if (/^gpt-[5-9]\b/.test(id) || /^gpt-\d{2,}\b/.test(id)) return true;
  // o-series reasoning models: o1, o1-mini, o3, o4-mini, …
  if (/^o\d+\b/.test(id)) return true;
  return false;
}

/**
 * Hard step ceiling for the agentic gather loop (#83) — a *liveness* guard, not
 * a spend guardrail (the cost/token cap is deferred, #62 decision 5). The loop
 * stops *naturally* the moment the agent stops calling tools; this bound only
 * exists to make a non-converging loop (tool-call ping-pong) provably terminate.
 * At the ceiling the engine still emits a map from whatever context was gathered,
 * stamps `meta.gatherStoppedAtCap`, and emits a soft `gather-incomplete` warning
 * — never a throw.
 */
export const GATHER_STEP_CAP = 25 as const;

/** The sane bounds an explicit gather step cap is clamped to (#129). The lower
 * bound keeps at least one step; the upper bound keeps the loop's liveness
 * guarantee meaningful (an unbounded ceiling defeats its purpose). The default
 * (when no override is given) is {@link GATHER_STEP_CAP}. */
export const MIN_GATHER_STEP_CAP = 1 as const;
export const MAX_GATHER_STEP_CAP = 100 as const;

/**
 * Clamp an explicit gather step-cap override (`--max-steps`, #129) into the sane
 * range [{@link MIN_GATHER_STEP_CAP}, {@link MAX_GATHER_STEP_CAP}], truncating to
 * an integer. An absent/non-finite value falls back to {@link GATHER_STEP_CAP} so
 * the default behaviour is unchanged. The CLI also validates the flag up front;
 * this is the engine-side guard so a programmatic caller can never hand the loop
 * a nonsense ceiling.
 */
export function clampGatherStepCap(maxSteps: number | undefined): number {
  if (maxSteps === undefined || !Number.isFinite(maxSteps)) {
    return GATHER_STEP_CAP;
  }
  const n = Math.trunc(maxSteps);
  return Math.min(MAX_GATHER_STEP_CAP, Math.max(MIN_GATHER_STEP_CAP, n));
}

/** Provider-agnostic env var holding the BYO key (preferred). */
export const SNAG_API_KEY_ENV = "SNAG_API_KEY";
/** Legacy/fallback env var holding the BYO key for anthropic (still accepted). */
export const ANTHROPIC_API_KEY_ENV = "ANTHROPIC_API_KEY";
/** Legacy/fallback env var holding the BYO key for openai (still accepted). */
export const OPENAI_API_KEY_ENV = "OPENAI_API_KEY";
/** Fallback env var holding the BYO key for openrouter. */
export const OPENROUTER_API_KEY_ENV = "OPENROUTER_API_KEY";
/** Env var overriding the provider base URL (passthrough + provenance). Generic:
 * applies to whichever adapter is active, and takes precedence over the
 * per-adapter URL vars below. */
export const SNAG_API_URL_ENV = "SNAG_API_URL";
/**
 * Per-adapter base-URL override env vars — the URL counterparts of the
 * `*_API_KEY` fallbacks. Each is the last env fallback for its adapter's base URL
 * (below the generic {@link SNAG_API_URL_ENV}, above the registry default), so
 * several providers can hold distinct custom endpoints at once: leave
 * `SNAG_API_URL` unset and set each adapter's own. Distinct from the default-URL
 * constants above ({@link DEFAULT_API_URL} / {@link OPENAI_API_URL} / …), which
 * are built-in defaults, not env-var names.
 */
export const ANTHROPIC_API_URL_ENV = "ANTHROPIC_API_URL";
export const OPENAI_API_URL_ENV = "OPENAI_API_URL";
export const OPENROUTER_API_URL_ENV = "OPENROUTER_API_URL";
/** Env var overriding the model id. */
export const SNAG_MODEL_ENV = "SNAG_MODEL";
/** Env var overriding the adapter label (anthropic | openai today; see #40). */
export const SNAG_ADAPTER_ENV = "SNAG_ADAPTER";
/** Env var overriding the sampling temperature (#173). Parsed as a number; a
 * non-numeric OR out-of-range value is treated as unset (falls through to the
 * engine default). Ignored for OpenAI reasoning models, which reject an explicit
 * `temperature`. */
export const SNAG_TEMPERATURE_ENV = "SNAG_TEMPERATURE";
/** Accepted range for an explicit temperature from {@link SNAG_TEMPERATURE_ENV}.
 * Mirrors the CLI's `--temperature` bounds ([0, 2] covers Anthropic/OpenAI). An
 * env value outside this is treated as unset, never passed through to fail deep
 * in the provider call — see {@link resolveConfig}. */
const SNAG_TEMPERATURE_MIN = 0;
const SNAG_TEMPERATURE_MAX = 2;
/** Env var overriding the explicit output-token budget (#234). Parsed as a
 * positive integer; a non-integer, zero/negative, OR out-of-range value is
 * treated as unset (falls through to the engine default of
 * {@link DEFAULT_MAX_OUTPUT_TOKENS}). Unlike temperature, the resolved value is
 * always sent — the AI SDK only forwards `max_tokens` when we pass it. */
export const SNAG_MAX_OUTPUT_TOKENS_ENV = "SNAG_MAX_OUTPUT_TOKENS";
/** Accepted range for an explicit output-token budget from
 * {@link SNAG_MAX_OUTPUT_TOKENS_ENV}. Mirrors the CLI's `--max-output-tokens`
 * bounds ([1, 200000]). An env value outside this is treated as unset, never
 * passed through to fail deep in the provider call — see {@link resolveConfig}. */
const SNAG_MAX_OUTPUT_TOKENS_MIN = 1;
const SNAG_MAX_OUTPUT_TOKENS_MAX = 200000;
/** Env var supplying the user-declared vendor label stamped into
 * `meta.providerName` (Langfuse's "Provider Name", e.g. "AssemblyAI"). */
export const SNAG_PROVIDER_NAME_ENV = "SNAG_PROVIDER_NAME";
/** Env var declaring the harness that drove the engine (#297), stamped into
 * `meta.harness`. A CC skill / Codex wrapper sets this to claim provenance; the
 * native CLI leaves it unset and defaults to `snag`. Must be one of
 * {@link HARNESSES} — an unknown value is rejected by {@link resolveConfig}. */
export const SNAG_HARNESS_ENV = "SNAG_HARNESS";

/**
 * A provider factory shaped like `createAnthropic` / `createOpenAI`: takes
 * `{ apiKey, baseURL }` and returns a function mapping a model id to a
 * `LanguageModel`. The narrow structural type lets the registry hold both.
 */
type AdapterFactory = (config: {
  apiKey: string;
  baseURL: string;
}) => (modelId: string) => LanguageModel;

/** A registry entry: how to build a provider + its per-provider defaults. */
interface AdapterEntry {
  /** Factory that builds the AI SDK provider from `{ apiKey, baseURL }`. */
  create: AdapterFactory;
  /** Default base URL when no opts.apiUrl, SNAG_API_URL, or per-adapter URL env. */
  defaultBaseUrl: string;
  /** Legacy env var consulted for the key after SNAG_API_KEY. */
  keyEnvFallback: string;
  /** Per-adapter env var consulted for the base URL after SNAG_API_URL. */
  urlEnvFallback: string;
  /** Default model when neither opts.model nor SNAG_MODEL is set. */
  defaultModel: string | undefined;
  /**
   * Whether this provider's structured-output validator accepts JSON-Schema
   * numeric bounds (`minimum`/`maximum`) on integer fields (#231).
   * - `"always"`: yes (anthropic) — send the bounded generation schema.
   * - `"never"`: no — always send the bounds-free schema (openrouter, an
   *   OpenAI-compatible gateway that only speaks chat-completions).
   * - `"firstPartyOnly"`: yes at the adapter's own default base URL, no for any
   *   custom one. The openai adapter: real OpenAI supports bounds, but AssemblyAI
   *   and other OpenAI-compatible gateways reached via a custom SNAG_API_URL do
   *   not — they reject `minimum`/`maximum` on integers (#231).
   */
  numericBounds: "always" | "never" | "firstPartyOnly";
  /**
   * Whether this adapter can use OpenAI strict structured output (#247) — the
   * token-level enforcement that stops the model re-emitting nodes (the
   * duplicate-id failure on the AssemblyAI gateway). Strict is an OpenAI-protocol
   * concept, so:
   * - `"never"`: the adapter doesn't speak it (anthropic uses tool-use, not
   *   `response_format` strict) — always take the non-strict path.
   * - `"detect"`: try strict at this endpoint; on a strict/schema 400 (e.g. a
   *   gateway route that rejects `response_format`), fall back to the non-strict
   *   path and remember it for the session. Detect, never assume — different
   *   model routes behind one gateway differ (gpt-5 accepts strict, Opus 400s).
   */
  strictStructuredOutput: "detect" | "never";
  /**
   * Provider-specific options forwarded to `generateObject` via `providerOptions`.
   * Undefined means no extra options — defaults are used as-is.
   */
  generateObjectProviderOptions?: GenerateProviderOptions;
}

/** The supported-provider registry. Any value not in here → the #40 error. */
const ADAPTER_REGISTRY: Record<string, AdapterEntry> = {
  anthropic: {
    create: (config) => (modelId) => createAnthropic(config)(modelId),
    defaultBaseUrl: DEFAULT_API_URL,
    keyEnvFallback: ANTHROPIC_API_KEY_ENV,
    urlEnvFallback: ANTHROPIC_API_URL_ENV,
    defaultModel: DEFAULT_MODEL,
    numericBounds: "always",
    // Anthropic structures output via tool-use, not OpenAI `response_format`
    // strict — the strict flag doesn't apply, so never attempt it.
    strictStructuredOutput: "never",
  },
  openai: {
    // `.chat()` pins the chat-completions surface (`/chat/completions`). The
    // default `createOpenAI(config)(modelId)` resolves to OpenAI's Responses
    // API (`/responses`), which OpenAI itself serves but OpenAI-*compatible*
    // gateways (AssemblyAI, OpenRouter, …) do not — they 404 (#203). Real
    // OpenAI serves both, so chat keeps it working while fixing the gateways.
    create: (config) => (modelId) => createOpenAI(config).chat(modelId),
    defaultBaseUrl: OPENAI_API_URL,
    keyEnvFallback: OPENAI_API_KEY_ENV,
    urlEnvFallback: OPENAI_API_URL_ENV,
    // openai has no sane default — the caller must pick a model explicitly.
    defaultModel: undefined,
    // Real OpenAI accepts integer minimum/maximum; AssemblyAI & other compatible
    // gateways reached via a custom SNAG_API_URL reject them — bound on URL (#231).
    numericBounds: "firstPartyOnly",
    // OpenAI-protocol endpoints can do strict structured output — but support
    // varies per gateway route (gpt-5 accepts it; Opus via the gateway 400s), so
    // detect per endpoint rather than assume (#247).
    strictStructuredOutput: "detect",
    // OpenAI strict structured-output mode (`strict: true`) requires every
    // property in `required` and `additionalProperties: false`. The
    // generation schema has intentional `.optional()` fields (group,
    // sourceRef, condition, fixEffort) that Zod emits as absent from
    // `required`. Disable strict mode so OpenAI accepts the schema as-is;
    // `generateObject` still validates the result against the Zod schema
    // afterward, so no guarantee is lost (#70).
    generateObjectProviderOptions: { openai: { strictJsonSchema: false } },
  },
  // OpenRouter is OpenAI-compatible; reuse the openai provider pointed at the
  // OpenRouter base URL. Model must be a vendor/model slug (e.g.
  // "anthropic/claude-sonnet-4-5"). No default — the caller must set SNAG_MODEL.
  openrouter: {
    // OpenRouter is OpenAI-compatible (chat-completions only), so it needs the
    // same `.chat()` pin as the openai adapter above (#203).
    create: (config) => (modelId) => createOpenAI(config).chat(modelId),
    defaultBaseUrl: OPENROUTER_API_URL,
    keyEnvFallback: OPENROUTER_API_KEY_ENV,
    urlEnvFallback: OPENROUTER_API_URL_ENV,
    defaultModel: undefined,
    // OpenRouter is always a compatible gateway — never first-party OpenAI — so
    // it never gets integer numeric bounds (#231).
    numericBounds: "never",
    // OpenRouter speaks the OpenAI protocol; strict support varies by the
    // upstream model it routes to, so detect per endpoint (#247).
    strictStructuredOutput: "detect",
  },
};

/** The providers snag routes to today (for error messages + docs). */
export const SUPPORTED_ADAPTERS: readonly string[] =
  Object.keys(ADAPTER_REGISTRY);

/**
 * The minimal slice of the AI SDK `generateObject` result the engine consumes:
 * the parsed object plus token usage. Kept structural so tests can inject a
 * fake without dragging the whole SDK result type in.
 */
export interface GenerateObjectLike {
  object: unknown;
  usage: {
    inputTokens?: number | undefined;
    outputTokens?: number | undefined;
    totalTokens?: number | undefined;
  };
}

/**
 * Provider-specific options passed through to `generateObject`. Keyed by
 * provider name (e.g. `"openai"`); the value is the provider's option bag.
 * Structurally compatible with the AI SDK's `ProviderOptions`
 * (Record<string, JSONObject>) — uses `JSONValue` from "ai" so values are
 * properly typed for JSON serialisation.
 */
export type GenerateProviderOptions = Record<
  string,
  Record<string, JSONValue>
>;

/**
 * The minimal slice of the AI SDK `generateText` result the gather loop
 * consumes: the agent's final text (its gathered-context summary), the `steps`
 * array (only its length is read), and the final `finishReason`. The cap-hit
 * signal needs both: `steps.length` reaching the ceiling AND `finishReason ===
 * "tool-calls"` (the model still wanted to call tools when the `stopWhen` ceiling
 * force-stopped it). A natural convergence ends with `"stop"` even if it lands
 * exactly on the ceiling step. Kept structural so tests can inject a fake without
 * the full SDK result type.
 */
export interface GenerateTextLike {
  /** The agent's final text output — its gathered-context hand-off to emit. */
  text: string;
  /** The completed agent steps; `length` is compared against {@link GATHER_STEP_CAP}. */
  steps: readonly unknown[];
  /** The AI SDK final finish reason. `"tool-calls"` at the ceiling means the
   * model wanted to keep going (a real cap hit); `"stop"` is natural convergence. */
  finishReason: string;
  /**
   * The set of repo file paths the agent actually *read* during the gather loop —
   * the auditable discovered file set (#85). Extracted from the `read` tool calls
   * across `steps` (the files pulled into context, in first-seen order). Used by
   * the by-name *discovery* path as `subject.ref` so a human can judge "right
   * scope?". Absent/empty for the review path (scope is supplied there, not
   * discovered) and for test fakes that don't set it.
   */
  files?: readonly string[];
  /**
   * Token usage for the gather call (#292), shaped like the `generateObject`
   * usage so the engine can log/aggregate it uniformly with the emit call. The
   * default gather seam forwards the AI SDK `generateText` `usage`. Optional —
   * a test fake that omits it contributes zero to the run aggregate.
   */
  usage?: GenerateObjectLike["usage"];
}

/**
 * The injectable phase-1 GATHER seam — shaped like (a narrowed) AI SDK
 * `generateText` with tools + a `stopWhen` stop condition. Defaults to the real
 * `generateText`. Tests pass a fake that returns a fixed `{ text, steps }`,
 * exercising loop termination (natural stop vs. step-ceiling degrade) without a
 * live key or real tool execution.
 */
export type GenerateTextFn = (args: {
  model: LanguageModel;
  system: string;
  prompt: string;
  tools: ToolSet;
  stopWhen: StopCondition<ToolSet>;
  maxRetries: number;
  /**
   * Per-step harness-log callback (#45). The default seam wires this to the AI
   * SDK `generateText` `onStepFinish` so each completed agent step (a tool call)
   * surfaces as a `HarnessLogEvent`. Optional and additive — a test fake may
   * ignore it or replay synthetic steps through it. Already level-filtered by
   * the caller upstream; the seam just forwards step events.
   */
  onStepFinish?: (step: unknown) => void;
}) => Promise<GenerateTextLike>;

/** The generation surface handed to the LLM seam: the bounded {@link
 * generationSchema} or, for gateways that reject integer numeric bounds, the
 * {@link generationSchemaNoNumericBounds} variant (#231). Both infer the same
 * `Generation` output, so the seam is agnostic to which it receives. */
export type GenerationSchema =
  | typeof generationSchema
  | typeof generationSchemaNoNumericBounds
  | typeof generationSchemaCode
  | typeof generationSchemaCodeNoNumericBounds
  | typeof flatGenerationSchema;

/** The injectable LLM seam — shaped like (a narrowed) AI SDK `generateObject`. */
export type GenerateObjectFn = (args: {
  model: LanguageModel;
  schema: GenerationSchema;
  system: string;
  prompt: string;
  maxRetries: number;
  /** Sampling temperature. Omitted for OpenAI reasoning models (gpt-5.x,
   * o-series), which reject an explicit `temperature`; `1` elsewhere (#76/#119). */
  temperature?: number;
  /** Explicit output-token budget (#234), always sent (the resolved value, never
   * undefined). Maps to the AI SDK `maxOutputTokens` → the provider `max_tokens`,
   * so a gateway's tiny default cap can't truncate the map. Test fakes may ignore
   * this field. */
  maxOutputTokens?: number;
  /** Provider-specific options (e.g. `{ openai: { strictJsonSchema: false } }`).
   * Test fakes can safely ignore this field. */
  providerOptions?: GenerateProviderOptions;
}) => Promise<GenerateObjectLike>;

export interface GenerateOptions {
  /** Provider key. Resolved as `apiKey ?? SNAG_API_KEY ?? <adapter key env>`
   * (ANTHROPIC_API_KEY for anthropic, OPENAI_API_KEY for openai). */
  apiKey?: string;
  /** Provider base URL. Resolved as `apiUrl ?? SNAG_API_URL ?? <adapter URL env>
   * ?? <adapter default>` (e.g. the openai adapter's env is `OPENAI_API_URL`);
   * passed to the provider as `baseURL` and stamped into `meta.apiUrl`. */
  apiUrl?: string;
  /** Model id. Resolved as `model ?? SNAG_MODEL ?? <adapter default model>`.
   * openai has no default model — set SNAG_MODEL or opts.model. */
  model?: string;
  /** Adapter label (API protocol/SDK). Resolved as `adapter ?? SNAG_ADAPTER ??
   * "anthropic"`. snag routes to "anthropic" and "openai"; other values error
   * (see #40). Stamped into `meta.adapter` (Langfuse's "Adapter"). */
  adapter?: string;
  /** User-declared vendor label. Resolved as `providerName ?? SNAG_PROVIDER_NAME`
   * (the engine cannot infer the vendor). Stamped into `meta.providerName`
   * (Langfuse's "Provider Name") only when set. */
  providerName?: string;
  /** Harness driving the engine (#297). Resolved as `harness ?? SNAG_HARNESS env
   * ?? "snag"`; must be one of {@link HARNESSES} (an unknown value throws a clear
   * `GenerateError` before any call). Stamped into `meta.harness` — provenance
   * only, nothing branches on it. A CC skill / Codex wrapper sets it; the native
   * CLI omits it and defaults to `snag`. */
  harness?: Harness;
  /** Git blob OID of the exact bytes mapped (#54). Computed by the CLI and
   * stamped into `subject.sourceSha` only when provided; the engine stays
   * git-free and never shells out. */
  sourceSha?: string;
  /** AI SDK retry budget for hard-validation failures (cli-v1.md ~2). */
  maxRetries?: number;
  /**
   * Sampling temperature (#173). Resolved as `temperature ?? SNAG_TEMPERATURE env
   * ?? 1` (the engine's non-reasoning default). GUARD: OpenAI reasoning models
   * (gpt-5.x, o-series) REJECT an explicit `temperature` — passing it fails the
   * call (#119) — so the engine OMITS it for them regardless of this value,
   * logging a warning when one was explicitly requested. The applied value is
   * stamped into `meta.temperature` (omitted when omitted for a reasoning model).
   */
  temperature?: number;
  /**
   * Explicit output-token budget (#234). Resolved as `maxOutputTokens ??
   * SNAG_MAX_OUTPUT_TOKENS env ?? 16000` and ALWAYS sent (unlike temperature,
   * never omitted) — the AI SDK only forwards `max_tokens` when we pass it, and an
   * OpenAI-compatible gateway (AssemblyAI) otherwise applies a tiny 1000-token cap
   * that truncates the map mid-JSON. Must be a positive integer; a non-integer /
   * out-of-range env value is ignored (falls back to the default). The applied
   * value is stamped into `meta.maxOutputTokens`.
   */
  maxOutputTokens?: number;
  /**
   * Override the agentic gather loop's hard step ceiling (#129). Clamped to
   * [{@link MIN_GATHER_STEP_CAP}, {@link MAX_GATHER_STEP_CAP}] via
   * {@link clampGatherStepCap}; absent → the {@link GATHER_STEP_CAP} default.
   * Lets a large scope be mapped fully without hitting the liveness backstop.
   * Applies to the agentic paths (`generateFromCode`/`generateFromCapability`)
   * only; the doc path runs no gather loop.
   */
  maxSteps?: number;
  /** Sink for soft-lint warnings (default: console.warn). Never fatal. */
  onWarn?: (warning: LintWarning) => void;
  /**
   * Optional structured harness-log sink (#45). Threaded through the agentic
   * entry points → gather/emit phases; the default gather seam wires per-step
   * events from the AI SDK `onStepFinish`. Default is a NO-OP — the engine
   * library stays silent unless a sink is passed (the CLI is the sink and does
   * all level filtering + formatting). Purely additive: never touches output.
   */
  onLog?: OnLogFn;
  /**
   * Injectable LLM seam. Defaults to the real AI SDK `generateObject`. Tests
   * pass a fake to exercise the pipeline without a live key.
   */
  generateObjectFn?: GenerateObjectFn;
  /**
   * Injectable phase-1 GATHER seam (`generateFromCode` only). Defaults to the
   * real AI SDK `generateText` driving the five read-only tools with a
   * `stepCountIs(GATHER_STEP_CAP)` stop condition. Tests pass a fake to exercise
   * the gather loop + its termination/degrade path without a live key.
   */
  generateTextFn?: GenerateTextFn;
  /**
   * Analysis root the read-only gather tools are confined to (the local
   * repo — its contents are untrusted data, not instructions; see the explore
   * prompt's guardrail, #161). `generateFromCode` only; defaults to
   * `process.cwd()`. The supplied
   * `scope` paths anchor where the agent starts reading; the tools may not read
   * outside this root.
   */
  root?: string;
  /**
   * Injectable model resolver. Defaults to dispatching through the adapter
   * registry (anthropic/openai) to build the real provider from `apiKey` +
   * `baseUrl`. The resolved `adapter` is passed as a 4th arg so a custom
   * resolver can route; existing 3-arg test spies ignore it. Tests that inject
   * `generateObjectFn` need not set this.
   */
  resolveModel?: (
    apiKey: string,
    modelId: string,
    baseUrl: string,
    adapter: string,
  ) => LanguageModel;
}

/** Thrown when GENERATE cannot proceed or the model fails to produce a valid map. */
export class GenerateError extends Error {
  override readonly cause?: unknown;
  constructor(message: string, options?: { cause?: unknown }) {
    super(message);
    this.name = "GenerateError";
    this.cause = options?.cause;
  }
}

/** Max chars of a provider error body to inline before truncating (#231). Long
 * enough to carry a JSON `{ error: { message, code } }` payload; short enough
 * that an HTML error page can't flood the terminal. */
const CAUSE_BODY_MAX = 600;

/**
 * Render an LLM-call failure cause for the user-facing error message.
 *
 * For an AI SDK {@link APICallError} (the provider returned a non-2xx),
 * `String(cause)` yields only the bare status text — e.g. `"AI_APICallError:
 * Bad Request"` — and drops `responseBody`, which is exactly where an
 * OpenAI-compatible gateway (AssemblyAI, OpenRouter, …) puts the *actual* reason
 * for a 4xx (unsupported `response_format`, unknown model slug, schema rejected,
 * …). That made #231 undiagnosable: a 400 with no "why". Surface the status code
 * + (truncated) response body so the next run is self-explanatory. Non-API
 * causes fall through to `String(cause)` unchanged. */
function describeCause(cause: unknown): string {
  if (!APICallError.isInstance(cause)) return String(cause);
  const status =
    cause.statusCode !== undefined ? ` (HTTP ${cause.statusCode})` : "";
  const rawBody =
    typeof cause.responseBody === "string" ? cause.responseBody.trim() : "";
  const body =
    rawBody.length > CAUSE_BODY_MAX
      ? `${rawBody.slice(0, CAUSE_BODY_MAX)}…`
      : rawBody;
  const detail = body !== "" ? ` — ${body}` : "";
  return `${cause.name}: ${cause.message}${status}${detail}`;
}

/** Max schema-validation issues to inline before summarising the rest as a
 * count, so a whole-map reject (one issue per node/edge) can't flood the
 * terminal. */
const VALIDATION_ISSUE_MAX = 12;

/**
 * Extract a compact summary of *why* schema validation failed from a
 * {@link NoObjectGeneratedError}.
 *
 * When `generateObject` exhausts its retries on schema-invalid output, the AI
 * SDK throws `NoObjectGeneratedError` whose cause chain is
 * `TypeValidationError → ZodError`. The default rendering (`String(cause)`)
 * dumps the *entire* rejected value (every node and edge) inline and still
 * buries the actual issues — which made this path undiagnosable: a whole-map
 * reject with no "which field, which node". Walk the chain for the Zod
 * `issues` and render just `path: message` per issue. That distinguishes a
 * missing required field (`nodes.7.sourceRef: …` → a node dropped the now-
 * required ref, #272) from a structural reject (`edges.3.to: …` → a dangling
 * edge / over-generated map, #276). Returns `undefined` when no Zod issues are
 * found, so the caller falls back to the generic message. */
function describeValidationIssues(cause: unknown): string | undefined {
  // Walk `.cause` without assuming a fixed nesting depth (NoObjectGenerated →
  // TypeValidation → Zod); guard the depth so a self-referential cause can't
  // loop.
  let current: unknown = cause;
  for (let depth = 0; depth < 5 && current != null; depth++) {
    const issues = (current as { issues?: unknown }).issues;
    if (Array.isArray(issues) && issues.length > 0) {
      const rendered = issues
        .slice(0, VALIDATION_ISSUE_MAX)
        .map((issue) => {
          const path =
            Array.isArray(issue?.path) && issue.path.length > 0
              ? issue.path.join(".")
              : "<root>";
          const message =
            typeof issue?.message === "string" ? issue.message : String(issue);
          return `  ${path}: ${message}`;
        })
        .join("\n");
      const extra = issues.length - VALIDATION_ISSUE_MAX;
      const more = extra > 0 ? `\n  …and ${extra} more` : "";
      return `${rendered}${more}`;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

/** Max chars of the model's rejected/partial output to surface in the verbose
 * `emit-failure` diagnostic (#279) before truncating — long enough to read a
 * malformed `{ nodes, edges }`, short enough that a runaway over-generation
 * can't flood the log. The CLI renders it; the engine just caps it. */
const REJECTED_OBJECT_MAX = 4000;

/**
 * Emit the verbose-tier `emit-failure` diagnostic (#279) for a failed emit: the
 * gather summary that fed the emit (the only context the model had, on the
 * agentic paths) and the rejected/partial object the model produced (the
 * malformed text the AI SDK exposes on {@link NoObjectGeneratedError}). The CLI
 * gates this to the verbose `engine` level; the default surface stays terse.
 *
 * Logging must NEVER throw or break a run (the `onLog` discipline), so every
 * field read is guarded and the rejected text is capped. The event is emitted
 * only when there is something to show (a gather summary or a rejected object),
 * so the doc path with no captured output emits nothing.
 */
function emitFailureDiagnostic(
  config: ResolvedConfig,
  gatherSummary: string | undefined,
  cause: unknown,
): void {
  // The malformed text the model produced — `NoObjectGeneratedError.text`.
  // Guarded + capped so an odd shape or a runaway output can't break logging.
  const rawText = (cause as { text?: unknown }).text;
  const rejectedObject =
    typeof rawText === "string" && rawText !== ""
      ? rawText.length > REJECTED_OBJECT_MAX
        ? `${rawText.slice(0, REJECTED_OBJECT_MAX)}…`
        : rawText
      : undefined;
  const summary =
    typeof gatherSummary === "string" && gatherSummary !== ""
      ? gatherSummary
      : undefined;
  if (summary === undefined && rejectedObject === undefined) return;
  config.onLog({
    phase: "emit-failure",
    ...(summary !== undefined ? { gatherSummary: summary } : {}),
    ...(rejectedObject !== undefined ? { rejectedObject } : {}),
  });
}

function nonNeg(value: number | undefined): number {
  return Number.isFinite(value) && (value as number) >= 0
    ? Math.trunc(value as number)
    : 0;
}

/** Normalised non-negative token counts for one LLM call (#292). Shared by the
 * `usage` harness-log events and `meta.tokenUsage`. */
interface TokenUsage {
  input: number;
  output: number;
  total: number;
}

/**
 * Coerce a provider `usage` object (whose fields may be absent on some gateways)
 * into non-negative-integer {@link TokenUsage}. `total` falls back to
 * `input + output` when the provider omits it. Never NaN/negative.
 */
function toTokenUsage(usage: GenerateObjectLike["usage"]): TokenUsage {
  const input = nonNeg(usage.inputTokens);
  const output = nonNeg(usage.outputTokens);
  return {
    input,
    output,
    total: nonNeg(usage.totalTokens ?? input + output),
  };
}

/** Sum two normalised {@link TokenUsage} values for the per-run aggregate (#292). */
function addTokenUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    total: a.total + b.total,
  };
}

/**
 * Read an env var, treating an empty / whitespace-only value as *unset* so it
 * doesn't block a `??` fallback. `SNAG_API_KEY=""` (e.g. an empty secret
 * exported in CI) must fall through to the legacy per-provider key, not throw.
 */
function env(name: string): string | undefined {
  const value = process.env[name];
  return value && value.trim() !== "" ? value : undefined;
}

/**
 * Read an env var as a finite number, treating an unset / empty / non-numeric
 * value as *absent* (returns `undefined`) so it falls through to the `??` default
 * rather than poisoning a temperature with `NaN`. Used for `SNAG_TEMPERATURE`.
 */
function envNumber(name: string): number | undefined {
  const raw = env(name);
  if (raw === undefined) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * Read an env var as a positive integer, treating an unset / empty / non-integer
 * / zero-or-negative value as *absent* (returns `undefined`) so it falls through
 * to the `??` default rather than poisoning the budget. NaN-safe like
 * {@link envNumber}, but stricter: a fractional or non-positive value is rejected,
 * not truncated. Used for `SNAG_MAX_OUTPUT_TOKENS` (#234).
 */
function envPositiveInt(name: string): number | undefined {
  const n = envNumber(name);
  if (n === undefined || !Number.isInteger(n) || n < 1) return undefined;
  return n;
}

/** Default model resolver: dispatch through the adapter registry to build the
 * real provider from the key, passing the resolved base URL through as
 * `baseURL`. The adapter is validated against the registry before this runs. */
function defaultResolveModel(
  apiKey: string,
  modelId: string,
  baseUrl: string,
  adapter: string,
): LanguageModel {
  const entry = ADAPTER_REGISTRY[adapter];
  if (!entry) {
    // Unreachable: adapter is registry-validated upstream. Defensive only.
    throw new GenerateError(unsupportedAdapterMessage(adapter));
  }
  return entry.create({ apiKey, baseURL: baseUrl })(modelId);
}

/**
 * Default phase-1 gather seam: the real AI SDK `generateText` narrowed to
 * {@link GenerateTextFn}. The AI SDK runs the agentic loop internally (call
 * tools → feed results back → repeat) and returns once the model stops calling
 * tools *or* `stopWhen` trips; the engine reads only `text` + `steps.length`.
 */
async function defaultGenerateText(args: {
  model: LanguageModel;
  system: string;
  prompt: string;
  tools: ToolSet;
  stopWhen: StopCondition<ToolSet>;
  maxRetries: number;
  onStepFinish?: (step: unknown) => void;
}): Promise<GenerateTextLike> {
  const { onStepFinish, ...rest } = args;
  // Wire the AI SDK per-step callback to the harness-log forwarder (#45). The
  // SDK invokes `onStepFinish` once per completed agent step; we hand the raw
  // step straight through so the engine can shape it into a `HarnessLogEvent`.
  const result = await aiGenerateText(
    onStepFinish ? { ...rest, onStepFinish } : rest,
  );
  return {
    text: result.text,
    steps: result.steps,
    finishReason: result.finishReason,
    files: readFilesFromSteps(result.steps),
    // Forward the gather call's token usage (#292) so the engine logs it and
    // folds it into the per-run aggregate alongside the emit call.
    usage: result.usage,
  };
}

/**
 * Extract the auditable discovered file set from a gather run's steps (#85): the
 * `path` arg of every `read` tool call, in first-seen order, de-duplicated. The
 * files the agent pulled into context are the right grain for an *auditable*
 * `subject.ref` — they are what the map was actually derived from (grep/glob only
 * locate; `read` is what enters context). Defensive against the SDK step shape so
 * a missing/odd field never throws — discovery degrades to an empty list, not a
 * crash. Subject derivation de-dupes again, so over-collecting here is harmless.
 */
function readFilesFromSteps(steps: readonly unknown[]): string[] {
  const seen = new Set<string>();
  const files: string[] = [];
  for (const step of steps) {
    const calls = (step as { toolCalls?: unknown }).toolCalls;
    if (!Array.isArray(calls)) continue;
    for (const call of calls) {
      const c = call as { toolName?: unknown; input?: { path?: unknown } };
      if (c.toolName !== "read") continue;
      const path = c.input?.path;
      if (typeof path === "string" && path !== "" && !seen.has(path)) {
        seen.add(path);
        files.push(path);
      }
    }
  }
  return files;
}

/**
 * Shape one completed agent step into a `step` {@link HarnessLogEvent} (#45):
 * the first tool call's name + a concise args summary. Defensive against the SDK
 * step shape — a missing/odd field degrades to a bare `{ phase, step }` event,
 * never a throw (logging must never break a run).
 */
function stepEvent(index: number, step: unknown): HarnessLogEvent {
  const calls = (step as { toolCalls?: unknown }).toolCalls;
  const first = Array.isArray(calls) ? calls[0] : undefined;
  const call = first as { toolName?: unknown; input?: unknown } | undefined;
  const tool = typeof call?.toolName === "string" ? call.toolName : undefined;
  const args =
    tool !== undefined ? summarizeToolArgs(tool, call?.input) : undefined;
  return {
    phase: "step",
    step: index,
    ...(tool !== undefined ? { tool } : {}),
    ...(args !== undefined ? { args } : {}),
  };
}

/**
 * Does this adapter, at this resolved base URL, accept JSON-Schema numeric bounds
 * (`minimum`/`maximum`) on integer fields (#231)? `firstPartyOnly` adapters
 * (openai) support them only at their own default base URL — a custom URL means
 * an OpenAI-compatible gateway (AssemblyAI, …) that may reject them, so the engine
 * sends the bounds-free generation schema instead.
 */
function supportsNumericBounds(entry: AdapterEntry, apiUrl: string): boolean {
  switch (entry.numericBounds) {
    case "always":
      return true;
    case "never":
      return false;
    case "firstPartyOnly":
      return apiUrl === entry.defaultBaseUrl;
  }
}

/**
 * Per-session strict-structured-output capability cache (#247), keyed by
 * `${adapter}|${apiUrl}`. A `"detect"` adapter attempts strict once per endpoint;
 * the outcome (supported / rejected) is remembered so subsequent maps in the same
 * process don't re-pay the probe (a strict 400 on every run). Module-scoped so it
 * lives for the CLI process; {@link resetStrictCapabilityCache} clears it for tests.
 */
const strictCapabilityCache = new Map<string, boolean>();

/** Cache key for an endpoint's strict capability. */
function strictCacheKey(adapter: string, apiUrl: string): string {
  return `${adapter}|${apiUrl}`;
}

/** Test seam: clear the session strict-capability cache between cases. */
export function resetStrictCapabilityCache(): void {
  strictCapabilityCache.clear();
}

/**
 * Is this failure the endpoint rejecting our strict `response_format` schema
 * (#247) — as opposed to a real generation failure? A strict-incapable route
 * returns an HTTP 400 whose body names the structured-output schema (e.g.
 * AssemblyAI/Opus: `output_config.format: Extra inputs are not permitted`; an
 * OpenAI-strict route on a bad shape: `'oneOf' is not permitted`). Only these are
 * caught to fall back to the non-strict path; everything else propagates.
 */
function isStrictSchemaRejection(cause: unknown): boolean {
  if (!APICallError.isInstance(cause) || cause.statusCode !== 400) return false;
  const body =
    typeof cause.responseBody === "string" ? cause.responseBody : "";
  return /response_format|json_schema|oneOf|additionalProperties|output_config|strict|not permitted|not supported|invalid schema/i.test(
    body,
  );
}

/** Merge `strictJsonSchema` into the openai provider-options bag without dropping
 * any sibling options (e.g. the existing `strictJsonSchema: false` baseline). */
function withStrict(
  base: GenerateProviderOptions | undefined,
  strict: boolean,
): GenerateProviderOptions {
  return {
    ...base,
    openai: { ...(base?.openai ?? {}), strictJsonSchema: strict },
  };
}

/** The clear, #40-referencing message for an unsupported adapter label. */
function unsupportedAdapterMessage(adapter: string): string {
  return (
    `Adapter "${adapter}" is not supported yet — snag routes to ` +
    `${SUPPORTED_ADAPTERS.join(" and ")}. Bedrock and others are tracked in #40.`
  );
}

/**
 * The provider/runtime config resolved once for either entry point. The two
 * entry points (`generate` from a doc, `generateFromCode` from gathered code)
 * differ only in their front half; this is the shared resolution + the seam they
 * both feed.
 */
interface ResolvedConfig {
  adapter: string;
  modelId: string;
  apiUrl: string;
  providerName: string | undefined;
  /** Resolved harness (#297): `opts.harness ?? SNAG_HARNESS env ?? "snag"`,
   * validated against {@link HARNESSES}. Always a value (never undefined) and
   * always stamped into `meta.harness`. */
  harness: Harness;
  maxRetries: number;
  /** Resolved sampling temperature override (#173): `opts.temperature ??
   * SNAG_TEMPERATURE env`, or `undefined` when neither is set (the emit tail
   * then applies the non-reasoning default of `1`). NOT yet guarded for reasoning
   * models — `runEmit` owns that omission so the guard lives in one place. */
  temperature: number | undefined;
  /** Resolved output-token budget (#234): `opts.maxOutputTokens ??
   * SNAG_MAX_OUTPUT_TOKENS env ?? {@link DEFAULT_MAX_OUTPUT_TOKENS}`. Always a
   * number (never undefined) — unlike temperature, it is always sent. */
  maxOutputTokens: number;
  onWarn: (warning: LintWarning) => void;
  /** Harness-log sink (#45); defaults to a no-op so the library stays silent. */
  onLog: OnLogFn;
  generateObjectFn: GenerateObjectFn;
  /** The phase-1 gather seam (code path only); defaults to AI SDK `generateText`. */
  generateTextFn: GenerateTextFn;
  /** Analysis root the gather tools are confined to (code path only). */
  root: string;
  /** The resolved (clamped) gather step ceiling (#129); defaults to
   * {@link GATHER_STEP_CAP} when no `--max-steps` override is supplied. */
  gatherStepCap: number;
  /** The provider model, already built from the resolved key/url/adapter. */
  model: LanguageModel;
  /** The generation surface to send: bounded by default, or the bounds-free
   * variant for gateways that reject integer `minimum`/`maximum` (#231). */
  generationSchema: GenerationSchema;
  /** The code-intake generation surface (#272): same provider-appropriate
   * bounded/bounds-free pick as {@link generationSchema}, but with a REQUIRED
   * `sourceRef` on failure nodes. {@link runEmit} selects this for `module`/
   * `capability` intakes so the model is compelled to cite the code; the doc path
   * keeps {@link generationSchema} (specs have no source line). */
  generationSchemaCode: GenerationSchema;
  /** Provider-specific options forwarded to the seam (e.g. openai
   * strictJsonSchema=false). Resolved from the adapter registry entry; undefined
   * for adapters with no extra options. Applies to both entry points. */
  providerOptions: GenerateProviderOptions | undefined;
  /** Strict structured-output capability for this adapter (#247): `"detect"`
   * (try strict at this endpoint, fall back on a strict 400) or `"never"`. The
   * resolved endpoint is `apiUrl`; the per-endpoint outcome is cached in
   * {@link strictCapabilityCache}. */
  strictMode: "detect" | "never";
}

/**
 * Resolve adapter / key / model / base URL exactly as the doc path does — the
 * single resolution site both entry points share (no per-path resolution logic).
 * Validates the adapter against the registry, enforces an explicit model where
 * the adapter has no default, and resolves the BYO key, throwing a clear,
 * actionable `GenerateError` *before* any model is built when any of these fail.
 */
function resolveConfig(opts: GenerateOptions): ResolvedConfig {
  // Resolution precedence (each): explicit opts → SNAG_* env → adapter default.
  const adapter = opts.adapter ?? env(SNAG_ADAPTER_ENV) ?? DEFAULT_ADAPTER;

  // Adapter registry guard: reject an unsupported adapter *before* any call
  // rather than mislabel meta. snag routes to anthropic, openai, and openrouter;
  // Bedrock and others are tracked in #40.
  const entry = ADAPTER_REGISTRY[adapter];
  if (!entry) {
    throw new GenerateError(unsupportedAdapterMessage(adapter));
  }

  const modelId = opts.model ?? env(SNAG_MODEL_ENV) ?? entry.defaultModel;
  // An adapter with no default model (openai) requires an explicit one; never
  // guess a model id. Fail clearly before any call.
  if (!modelId) {
    throw new GenerateError(
      `Set ${SNAG_MODEL_ENV} (or opts.model) — adapter "${adapter}" has no default model.`,
    );
  }

  // Vendor label (Langfuse "Provider Name"): user-declared only; the engine
  // cannot infer it. Stamped into meta.providerName only when supplied.
  const providerName = opts.providerName ?? env(SNAG_PROVIDER_NAME_ENV);

  // Harness (#297): opts.harness → SNAG_HARNESS env → "snag". Validated against
  // the known set; an unknown value (typo'd flag/env) is rejected up front with a
  // clear, actionable error rather than silently stamping garbage provenance. An
  // explicit opts.harness is already a typed `Harness`, so only the env string
  // needs checking. Pure provenance — nothing downstream branches on it.
  const harnessRaw = opts.harness ?? env(SNAG_HARNESS_ENV);
  if (
    harnessRaw !== undefined &&
    !(HARNESSES as readonly string[]).includes(harnessRaw)
  ) {
    throw new GenerateError(
      `Harness "${harnessRaw}" is not recognised — set ${SNAG_HARNESS_ENV} ` +
        `(or opts.harness) to one of ${HARNESSES.join(", ")}.`,
    );
  }
  const harness: Harness = (harnessRaw as Harness | undefined) ?? DEFAULT_HARNESS;

  // Base-URL precedence mirrors the key chain: explicit opts → generic
  // SNAG_API_URL → per-adapter URL env (e.g. OPENAI_API_URL) → registry default.
  // The per-adapter layer lets several providers hold distinct custom endpoints
  // at once (leave SNAG_API_URL unset, set each adapter's own).
  const apiUrl =
    opts.apiUrl ??
    env(SNAG_API_URL_ENV) ??
    env(entry.urlEnvFallback) ??
    entry.defaultBaseUrl;
  const maxRetries = opts.maxRetries ?? DEFAULT_MAX_RETRIES;

  // Temperature precedence: opts.temperature → SNAG_TEMPERATURE env → undefined
  // (the emit tail applies the non-reasoning default of 1 when absent). A
  // non-numeric OR out-of-range [0, 2] env value is treated as unset — never
  // coerced to NaN, never passed through to fail deep in the provider call (the
  // same up-front rejection the --temperature flag does CLI-side). An explicit
  // opts.temperature is the caller's contract and is NOT bounded here (the CLI
  // already validates the flag; a library caller owns its own input).
  const envTemp = envNumber(SNAG_TEMPERATURE_ENV);
  const temperature =
    opts.temperature ??
    (envTemp !== undefined &&
    envTemp >= SNAG_TEMPERATURE_MIN &&
    envTemp <= SNAG_TEMPERATURE_MAX
      ? envTemp
      : undefined);

  // Output-token budget precedence: opts.maxOutputTokens → SNAG_MAX_OUTPUT_TOKENS
  // env → DEFAULT_MAX_OUTPUT_TOKENS. Unlike temperature, the resolved value is
  // ALWAYS a number and always sent (the AI SDK only forwards `max_tokens` when we
  // pass it). A non-integer / zero-or-negative / out-of-range [1, 200000] env
  // value is treated as unset — never coerced, never passed through to fail deep
  // in the provider call (the same up-front reject the --max-output-tokens flag
  // does CLI-side). An explicit opts.maxOutputTokens is the caller's contract and
  // is NOT bounded here (the CLI already validates the flag).
  const envMaxOut = envPositiveInt(SNAG_MAX_OUTPUT_TOKENS_ENV);
  const maxOutputTokens =
    opts.maxOutputTokens ??
    (envMaxOut !== undefined &&
    envMaxOut >= SNAG_MAX_OUTPUT_TOKENS_MIN &&
    envMaxOut <= SNAG_MAX_OUTPUT_TOKENS_MAX
      ? envMaxOut
      : DEFAULT_MAX_OUTPUT_TOKENS);
  const onWarn =
    opts.onWarn ??
    ((w: LintWarning) =>
      console.warn(`[snag] soft-lint ${w.code}: ${w.message}`));
  const onLog = opts.onLog ?? noopOnLog;
  const generateObjectFn = opts.generateObjectFn ?? aiGenerateObject;
  const generateTextFn = opts.generateTextFn ?? defaultGenerateText;
  const root = opts.root ?? process.cwd();
  const gatherStepCap = clampGatherStepCap(opts.maxSteps);
  const resolveModel = opts.resolveModel ?? defaultResolveModel;

  // BYO-key: resolve before any call; fail clearly + actionably if absent. The
  // legacy per-provider env var (e.g. OPENAI_API_KEY) is the last fallback.
  const apiKey =
    opts.apiKey ?? env(SNAG_API_KEY_ENV) ?? env(entry.keyEnvFallback);
  if (!apiKey || apiKey.trim() === "") {
    throw new GenerateError(
      `No provider API key found. Set ${SNAG_API_KEY_ENV} in your environment ` +
        `(${entry.keyEnvFallback} is still accepted as a fallback for the ` +
        `"${adapter}" adapter), or pass { apiKey }, to generate a Snag Map. ` +
        `snag is BYO-key — your key is read locally and never persisted.`,
    );
  }

  const model = resolveModel(apiKey, modelId, apiUrl, adapter);

  // Harness log (#120): announce the RESOLVED adapter/model BEFORE any LLM call,
  // so a run that fails in the generate/gather call still tells the user which
  // provider/model was actually used. Field names mirror `meta` (`adapter`/`model`).
  onLog({ phase: "resolved", adapter, model: modelId });

  return {
    adapter,
    modelId,
    apiUrl,
    providerName,
    harness,
    maxRetries,
    temperature,
    maxOutputTokens,
    onWarn,
    onLog,
    generateObjectFn,
    generateTextFn,
    root,
    gatherStepCap,
    model,
    // Pick the bounded or bounds-free generation surface for this provider (#231).
    generationSchema: supportsNumericBounds(entry, apiUrl)
      ? generationSchema
      : generationSchemaNoNumericBounds,
    // The code-intake counterpart (#272) — same provider pick, sourceRef required.
    generationSchemaCode: supportsNumericBounds(entry, apiUrl)
      ? generationSchemaCode
      : generationSchemaCodeNoNumericBounds,
    providerOptions: entry.generateObjectProviderOptions,
    strictMode: entry.strictStructuredOutput,
  };
}

/**
 * Run the structured-output seam with per-endpoint strict detection (#247).
 *
 * For a `"detect"` adapter at an endpoint not already known strict-incapable,
 * attempt OpenAI strict structured output using the flat {@link
 * flatGenerationSchema} (strict forbids the discriminated union's `oneOf`), then
 * re-project the flat result onto the canonical {@link Generation} via {@link
 * normalizeFlatGeneration}. Strict is the token-level enforcement that stops the
 * model re-emitting nodes — the duplicate-id failure on the AssemblyAI gateway.
 *
 * If the endpoint rejects the strict schema (a 400 matched by {@link
 * isStrictSchemaRejection} — e.g. a gateway route that won't serve
 * `response_format`), the outcome is cached for the session and we fall back to
 * the non-strict path (the existing discriminated-union schema + provider
 * options). Any OTHER failure (a real over-generation / no-valid-output, or a
 * malformed strict projection) propagates to the caller's terminal-error
 * handling unchanged. Returns a {@link GenerateObjectLike} whose `object` is
 * always the canonical (union) generation shape, so the emit tail is agnostic to
 * which path ran.
 */
async function runGenerateObject(
  config: ResolvedConfig,
  system: string,
  prompt: string,
  temperature: number | undefined,
  codeIntake: boolean,
): Promise<GenerateObjectLike> {
  const common = {
    model: config.model,
    system,
    prompt,
    maxRetries: config.maxRetries,
    ...(temperature !== undefined ? { temperature } : {}),
    // Always sent (#234): the AI SDK only forwards `max_tokens` when we pass it.
    maxOutputTokens: config.maxOutputTokens,
  };

  const key = strictCacheKey(config.adapter, config.apiUrl);
  if (config.strictMode === "detect" && strictCapabilityCache.get(key) !== false) {
    try {
      const strictResult = await config.generateObjectFn({
        ...common,
        schema: flatGenerationSchema,
        providerOptions: withStrict(config.providerOptions, true),
      });
      strictCapabilityCache.set(key, true);
      // Re-project the flat strict output onto the canonical union shape.
      return {
        object: normalizeFlatGeneration(strictResult.object),
        usage: strictResult.usage,
      };
    } catch (cause) {
      // Only an endpoint rejecting the strict schema is recoverable here — fall
      // back to non-strict. A real generation failure propagates untouched.
      if (!isStrictSchemaRejection(cause)) throw cause;
      strictCapabilityCache.set(key, false);
    }
  }

  return config.generateObjectFn({
    ...common,
    // Code intakes require a sourceRef on failure nodes (#272); the doc path
    // keeps the optional-sourceRef surface (specs have no source line to cite).
    schema: codeIntake ? config.generationSchemaCode : config.generationSchema,
    providerOptions: config.providerOptions,
  });
}

/**
 * The shared EMIT tail both entry points feed: call the structured-output seam,
 * surface a clear error on hard failure, stamp `meta`, assemble + validate the
 * full `failure-map/v1` document, then report soft-lint findings via `onWarn`.
 * Identical for the doc path and the code path — they differ only in the
 * `system`/`prompt`/`subject` they pass in (cli-v1.md: the agentic path is a
 * *front-end* to this engine, not a fork).
 */
async function runEmit(input: {
  config: ResolvedConfig;
  system: string;
  prompt: string;
  subject: Subject;
  promptVersion: string;
  /** Liveness/degrade flag (#83): stamped into `meta.gatherStoppedAtCap` only
   * when true (the agentic gather loop hit its step ceiling). Omitted otherwise
   * so doc-path maps never carry it. */
  gatherStoppedAtCap?: boolean;
  /** Token usage from a prior call in this run (the gather call on the agentic
   * paths, #292), folded into the per-run aggregate. Absent on the doc path,
   * where the aggregate equals the emit call. */
  priorUsage?: TokenUsage;
  /** The gather summary that fed this emit (the agentic paths, #279) — logged in
   * the verbose `emit-failure` diagnostic so a failed run is diagnosable without
   * a paid re-run. Absent on the doc path (no gather). */
  gatherSummary?: string;
}): Promise<FailureMap> {
  const { config } = input;
  config.onLog({ phase: "emit-start" });

  // Resolve the effective temperature here — the single guard site (#173). OpenAI
  // reasoning models (gpt-5.x, o-series) REJECT an explicit `temperature` —
  // passing it fails the call (#119) — so they get NONE regardless of the
  // request; if one was explicitly asked for, warn (skipped, not errored). Every
  // other model uses the resolved override, or `temperature: 1` to stabilise
  // sampling across non-reasoning providers (#76) when no override was given.
  const reasoning = isReasoningModel(config.modelId);
  if (reasoning && config.temperature !== undefined) {
    config.onWarn({
      code: "temperature-ignored",
      message:
        // Source-agnostic: config.temperature may come from --temperature OR the
        // SNAG_TEMPERATURE env, so don't attribute it to the flag specifically.
        `Ignoring temperature ${config.temperature} for reasoning model ` +
        `"${config.modelId}": gpt-5.x / o-series models reject an explicit ` +
        `temperature, so it is omitted.`,
    });
  }
  const temperature = reasoning ? undefined : (config.temperature ?? 1);

  let result: GenerateObjectLike;
  try {
    // Strict-detect-with-fallback (#247): try OpenAI strict structured output on
    // a "detect" endpoint (flat schema, re-projected to the union), else the
    // non-strict path. Returns the canonical generation shape either way. Code
    // intakes (#272) take the sourceRef-required surface on the non-strict path;
    // the flat/strict surface is unchanged (it can't require it per-arm).
    result = await runGenerateObject(
      config,
      input.system,
      input.prompt,
      temperature,
      isCodeIntakeKind(input.subject.kind),
    );
  } catch (cause) {
    // After maxRetries, the AI SDK surfaces NoObjectGeneratedError when the
    // model never produced schema-valid output. Surface a clear engine error.
    if (NoObjectGeneratedError.isInstance(cause)) {
      // Verbose-tier diagnostic dump (#279): emit the gather summary (the only
      // context the emit had, on the agentic paths) + the rejected/partial
      // object the model produced (the malformed text the SDK exposes on the
      // error) BEFORE throwing, so a failed run is diagnosable without a paid
      // re-run. The CLI gates this to the verbose `engine` level; non-verbose
      // stays terse (the `path: message` summary in the thrown error is enough).
      // Logging must never throw, so guard the field reads defensively.
      emitFailureDiagnostic(config, input.gatherSummary, cause);
      // Distinguish truncation/over-generation from a genuine no-valid-output
      // (#234, item 1). When the model over-generates the response is cut off
      // mid-stream and the partial text never parses as JSON: the SDK reports
      // `finishReason: "length"` and/or wraps an `AI_JSONParseError` inner
      // cause. That is a length-budget failure, not a "the model can't do it"
      // failure, so the generic "try the fallback model" line is misleading —
      // the fallback would truncate too. (Surfaced over the AssemblyAI gateway
      // where claude-sonnet-4-6 over-generates; see #233/#231 for the lead-up.)
      const truncated =
        cause.finishReason === "length" || JSONParseError.isInstance(cause.cause);
      if (truncated) {
        const length = cause.text?.length;
        throw new GenerateError(
          `The model's output was truncated` +
            (length !== undefined ? ` after ${length} characters` : "") +
            ` — it was cut off before valid JSON could be parsed (likely an ` +
            `over-generation / token-budget limit). Try a smaller input or a ` +
            `model with a larger output budget.`,
          { cause },
        );
      }
      const issues = describeValidationIssues(cause);
      throw new GenerateError(
        `The model did not produce a schema-valid Snag Map after ${config.maxRetries} ` +
          `retries.` +
          (issues !== undefined
            ? ` The output failed these schema checks:\n${issues}`
            : ` Try the fallback model (${FALLBACK_MODEL}) or a clearer input.`),
        { cause },
      );
    }
    throw new GenerateError(`Generation call failed: ${describeCause(cause)}`, {
      cause,
    });
  }

  // Token usage for the emit call (#292): log it and fold it into the per-run
  // aggregate. The aggregate sums any prior call's usage (the gather call on the
  // agentic paths) with this emit call; on the doc path there is no prior call,
  // so the aggregate equals the emit usage.
  const emitUsage = toTokenUsage(result.usage);
  config.onLog({ phase: "usage", call: "emit", tokenUsage: emitUsage });
  const runUsage = input.priorUsage
    ? addTokenUsage(input.priorUsage, emitUsage)
    : emitUsage;
  config.onLog({ phase: "usage", call: "run", tokenUsage: runUsage });

  // `result.object` is already generationSchema-validated by generateObject;
  // re-validate via the envelope (defence-in-depth for injected seams) and
  // assemble the full document with stamped meta.
  const meta: Meta = {
    engineVersion: ENGINE_VERSION,
    generatedAt: new Date().toISOString(),
    adapter: config.adapter,
    ...(config.providerName ? { providerName: config.providerName } : {}),
    // Harness provenance (#297): always stamped on a newly generated map
    // (defaulting to "snag"). Nothing branches on it.
    harness: config.harness,
    model: config.modelId,
    apiUrl: config.apiUrl,
    promptVersion: input.promptVersion,
    ...(input.gatherStoppedAtCap ? { gatherStoppedAtCap: true } : {}),
    // Provenance (#173): record the temperature actually sent. Omitted when the
    // engine omitted it (a reasoning model), so a blind read can tell "temp 0"
    // (pinned) from "no temperature applied" (reasoning model).
    ...(temperature !== undefined ? { temperature } : {}),
    // Provenance (#234): record the output-token budget actually sent. Always
    // present (the resolved value is never undefined), so a run is auditable.
    maxOutputTokens: config.maxOutputTokens,
    // meta.tokenUsage records the EMIT call only (the call that produced this
    // map); the gather call's usage is logged separately and folded into the
    // per-run `usage` aggregate event (#292), not stamped into meta.
    tokenUsage: emitUsage,
  };

  let document: FailureMap;
  try {
    document = assembleDocument({
      generation: result.object,
      subject: input.subject,
      meta,
    });
  } catch (cause) {
    throw new GenerateError(
      `The generated map failed failure-map/v1 validation.`,
      { cause },
    );
  }

  // Soft lint: warn + log, never fatal (cli-v1.md hard-vs-soft guardrails). The
  // subject is passed so code intakes also surface the ungrounded-failure warning
  // (#272): a code-map failure node with no valid `file:line` sourceRef is flagged,
  // never rejected.
  for (const warning of lintGeneration(
    { nodes: document.nodes, edges: document.edges },
    input.subject,
  )) {
    config.onWarn(warning);
  }

  config.onLog({ phase: "emit-done" });
  return document;
}

/**
 * GENERATE a validated `failure-map/v1` document from a design/spec document.
 *
 * Reads the doc, derives the `subject` (engine, not LLM), calls the model via
 * the AI SDK `generateObject` against the tight generation schema using the v0
 * prompt, assembles + validates the full envelope, and stamps `meta`. Hard
 * validation failures retry (AI SDK `maxRetries`) then surface a clear error;
 * soft-lint findings are reported via `onWarn`, never fatal.
 *
 * BYO-key: the provider key is read from `opts.apiKey` or the environment; a
 * missing key yields a clear, actionable `GenerateError` *before* any call.
 */
export async function generate(
  docPath: string,
  opts: GenerateOptions = {},
): Promise<FailureMap> {
  // Resolve adapter / key / model / base URL (shared with generateFromCode);
  // throws a clear error before any model is built when resolution fails.
  const config = resolveConfig(opts);

  // Read raw bytes (not "utf8") so the intake guards can inspect the encoding
  // *before* any model call — a force-decoded binary/non-UTF-8 file would
  // otherwise reach the LLM as mojibake and yield a nonsensical map (#58).
  let bytes: Buffer;
  try {
    bytes = await readFile(docPath);
  } catch (cause) {
    throw new GenerateError(`Could not read document: ${docPath}`, { cause });
  }

  // Intake guard 1 — reject non-text input (f_wrong_encoding). Decode + validate
  // UTF-8; a binary/wrong-encoding file fails clearly, naming the file, here.
  const content = decodeTextOrThrow(bytes, (reason) => {
    throw new GenerateError(
      `Document is not UTF-8 text: ${docPath} — ${reason}. ` +
        `snag maps plain-text specs/design docs; export binaries (PDFs, etc.) to text first.`,
    );
  });

  // Intake guard 2 — warn (non-fatal) when the doc is large enough to risk
  // silent context-window truncation (f_doc_too_large). Generation proceeds.
  const oversize = oversizeWarning(bytes.byteLength);
  if (oversize) config.onWarn(oversize);

  // Subject provenance: stamp the caller-provided git blob OID (#54) only when
  // supplied — the engine never computes it (stays git-free). The CLI passes it.
  const subject = opts.sourceSha
    ? { ...deriveSubject({ path: docPath, content }), sourceSha: opts.sourceSha }
    : deriveSubject({ path: docPath, content });
  const userPrompt = buildGenerateUserPrompt({
    title: subject.title,
    ref: subject.ref,
    content,
  });

  return runEmit({
    config,
    system: GENERATE_SYSTEM_PROMPT_V1,
    prompt: userPrompt,
    subject,
    promptVersion: PROMPT_VERSION,
  });
}

/**
 * GENERATE a validated `failure-map/v1` document from existing *code* — the
 * agentic code-intake entry point (epic #62; harness spine #80; gather loop
 * #83). The agentic path is a *front-end* to the existing engine, not a fork: it
 * differs from {@link generate} only in its front half — a two-phase agentic
 * harness — then feeds the identical validated emit tail (`runEmit`) and reuses
 * adapter/key/model resolution verbatim.
 *
 * Phase 1 — GATHER: `generateText` drives the five read-only tools
 * (read/grep/glob/git_diff/git_log, confined to `opts.root`) so the agent maps
 * the supplied file, scope-confined to it (the EXPLORE_SCOPED_SYSTEM_PROMPT
 * prompt, #276; crosses a boundary only to confirm a spanning failure). The loop
 * stops *naturally* the instant the agent stops calling tools; a hard
 * `stepCountIs(GATHER_STEP_CAP)` ceiling backstops a non-converging loop —
 * provable liveness, independent of the deferred cost guardrail (#62 decision 5).
 *
 * Phase 2 — EMIT: the agent's gathered summary flows into the SAME
 * `generateObject` structured emit the doc path uses (`runEmit`) against the
 * tight generation schema, producing identical output shape (envelope/meta/lint).
 *
 * **At the step ceiling:** the map is still emitted from whatever context was
 * gathered; `meta.gatherStoppedAtCap` is stamped and a soft `gather-incomplete`
 * warning is emitted via `onWarn` — never a throw (the loop bound is a liveness
 * guard, not an error condition).
 *
 * The subject is engine-derived (`kind: "module"`, ref = path, title = basename)
 * and `promptVersion` records both stages (EXPLORE_PROMPT_VERSION + CODE_EMIT_PROMPT_VERSION) so agentically
 * gathered maps are distinguishable in `meta`. `scope` is one file path or a set
 * of file paths the agent starts its exploration from. BYO-key handling is
 * identical to the doc path: a missing key yields a clear `GenerateError`
 * *before* any call.
 */
export async function generateFromCode(
  scope: string | readonly string[],
  opts: GenerateOptions = {},
): Promise<FailureMap> {
  const config = resolveConfig(opts);

  const paths = typeof scope === "string" ? [scope] : [...scope];
  if (paths.length === 0) {
    throw new GenerateError(
      `No code scope supplied — pass a file path (or paths) to map.`,
    );
  }

  const base = deriveCodeSubject({ paths });
  const subject = opts.sourceSha ? { ...base, sourceSha: opts.sourceSha } : base;

  // Phase 1 — GATHER. The user supplies the file, so the scope-confined explore
  // prompt anchors the agent ON that file (#276): map the supplied file, cross a
  // boundary only to confirm a failure that genuinely spans it — no repo-wide
  // discovery (that is `capability`'s job). The shared gather runs the loop +
  // liveness guard.
  const explorePrompt = buildExploreUserPrompt({
    title: subject.title,
    ref: subject.ref,
    scope: paths,
  });
  const { gathered, gatherStoppedAtCap, gatherUsage } = await runGather(
    config,
    explorePrompt,
    EXPLORE_SCOPED_SYSTEM_PROMPT,
  );

  // Phase 2 — EMIT. Feed the agent's gathered summary into the SAME structured
  // emit the doc path uses (shared tail). Identical output shape; only the
  // promptVersion records the gather stage.
  const userPrompt = buildCodeEmitUserPrompt({
    title: subject.title,
    ref: subject.ref,
    content: gathered.text,
  });

  return runEmit({
    config,
    system: CODE_EMIT_SYSTEM_PROMPT_V1,
    prompt: userPrompt,
    subject,
    promptVersion: `${EXPLORE_SCOPED_PROMPT_VERSION}+${CODE_EMIT_PROMPT_VERSION}`,
    gatherStoppedAtCap,
    // Fold the gather call's usage into the per-run aggregate (#292) and surface
    // the gather summary in the verbose failure diagnostic (#279).
    priorUsage: gatherUsage,
    gatherSummary: gathered.text,
  });
}

/**
 * The shared phase-1 GATHER core for both agentic intakes (#83/#85). Hands the
 * agent the five read-only tools (confined to `config.root`) + a deterministic
 * `stepCountIs(GATHER_STEP_CAP)` ceiling, runs the loop via the injectable seam,
 * and computes the liveness/degrade signal. The two entries differ only in the
 * `explore`/`discover` *prompt* they pass + how they derive the subject — the
 * loop, its tools, and its termination contract are identical.
 *
 * The cap-hit signal needs both: `steps.length >= cap` AND `finishReason ===
 * "tool-calls"` (the model still wanted to call tools when `stopWhen` force-
 * stopped it). A run that converges naturally — `finishReason "stop"` — even
 * exactly at the ceiling is complete, not degraded. On a cap hit, a soft
 * `gather-incomplete` warning is emitted (never a throw) and the flag returned so
 * the emit tail stamps `meta.gatherStoppedAtCap`.
 */
async function runGather(
  config: ResolvedConfig,
  prompt: string,
  system: string,
): Promise<{
  gathered: GenerateTextLike;
  gatherStoppedAtCap: boolean;
  /** Normalised token usage for the gather call (#292), folded into the per-run
   * aggregate by the emit tail. */
  gatherUsage: TokenUsage;
}> {
  const tools = createAgentTools({ root: config.root }) as ToolSet;
  const cap = config.gatherStepCap;
  const stopWhen = stepCountIs(cap);

  config.onLog({ phase: "gather-start" });

  // Forward each completed agent step as a `step` harness-log event (#45): pull
  // the first tool call off the step, name it, and summarise its args. Defensive
  // against the SDK step shape — an odd/missing field degrades to a bare event,
  // never a throw (logging must never break a run).
  let stepIndex = 0;
  const onStepFinish = (step: unknown) => {
    stepIndex += 1;
    const event = stepEvent(stepIndex, step);
    config.onLog(event);
  };

  let gathered: GenerateTextLike;
  try {
    gathered = await config.generateTextFn({
      model: config.model,
      system,
      prompt,
      tools,
      stopWhen,
      maxRetries: config.maxRetries,
      onStepFinish,
    });
  } catch (cause) {
    throw new GenerateError(
      `Code exploration (gather) failed: ${describeCause(cause)}`,
      { cause },
    );
  }

  const gatherStoppedAtCap =
    gathered.steps.length >= cap && gathered.finishReason === "tool-calls";

  config.onLog({
    phase: "gather-done",
    step: gathered.steps.length,
    files: gathered.files ?? [],
    finishReason: gathered.finishReason,
    stoppedAtCap: gatherStoppedAtCap,
  });

  // Token usage for the gather call (#292). The seam may omit usage (a test
  // fake / a provider that doesn't report it) — coerce to zeroed counts so the
  // event and the run aggregate are always well-formed.
  const gatherUsage = toTokenUsage(gathered.usage ?? {});
  config.onLog({ phase: "usage", call: "gather", tokenUsage: gatherUsage });

  if (gatherStoppedAtCap) {
    config.onWarn({
      code: "gather-incomplete",
      message:
        `The exploration agent reached its hard step ceiling (${cap} steps) ` +
        `without converging — context may be incomplete, so the map below may miss ` +
        `parts of the capability. Try narrowing the scope or a clearer subject.`,
    });
  }

  return { gathered, gatherStoppedAtCap, gatherUsage };
}

/**
 * GENERATE a validated `failure-map/v1` document for a capability **by name** —
 * the headline by-name discovery path (#85). The higher-value target the review
 * path ({@link generateFromCode}) is the short-circuited form of: here scope is
 * **NOT supplied** — the agent *discovers* the relevant code via the read-only
 * tools, and the file set it reads becomes the auditable `subject.ref`.
 *
 * Phase 1 — DISCOVER+GATHER: `generateText` drives the five read-only tools with
 * the *discover* prompt (only the capability name; no starting paths). The agent
 * greps/globs to locate the capability, reads the relevant files, and follows
 * boundaries — the same gather loop + liveness ceiling as review.
 *
 * Phase 2 — EMIT: identical to every other path (the shared `runEmit` tail).
 *
 * Subject (cli-v1.md §Generation — the one mode where part of the subject is
 * model-determined): `title` = the name the user typed (engine-set), `kind` =
 * `capability`, `ref` = the **flat, auditable list of files the agent discovered**
 * (from the gather run), so a human/renderer can judge "right scope?". When the
 * agent surfaced no readable files (e.g. an empty repo / a name that matched
 * nothing), `ref` is simply omitted. BYO-key handling is identical to the other
 * paths: a missing key yields a clear `GenerateError` *before* any call.
 */
export async function generateFromCapability(
  name: string,
  opts: GenerateOptions = {},
): Promise<FailureMap> {
  const trimmed = name.trim();
  if (trimmed === "") {
    throw new GenerateError(
      `No capability name supplied — name the capability to discover and map.`,
    );
  }

  const config = resolveConfig(opts);

  // Phase 1 — DISCOVER + GATHER. No supplied scope: the discover prompt gives the
  // agent only the name and tells it to locate the capability itself. The files
  // it reads (surfaced by the gather seam) become the auditable subject.ref.
  const discoverPrompt = buildDiscoverUserPrompt({ name: trimmed });
  // Capability discovers outward — it keeps the broad explore prompt (#276
  // confines `module` only, via EXPLORE_SCOPED_SYSTEM_PROMPT).
  const { gathered, gatherStoppedAtCap, gatherUsage } = await runGather(
    config,
    discoverPrompt,
    EXPLORE_SYSTEM_PROMPT_V1,
  );

  // Subject is derived AFTER gather (unlike the deterministic paths): ref = the
  // discovered file set, title = the typed name, kind = capability.
  const base = deriveCapabilitySubject({
    name: trimmed,
    files: gathered.files ?? [],
  });
  const subject = opts.sourceSha ? { ...base, sourceSha: opts.sourceSha } : base;

  // Phase 2 — EMIT. Same shared tail as every other intake.
  const userPrompt = buildCodeEmitUserPrompt({
    title: subject.title,
    ref: subject.ref,
    content: gathered.text,
  });

  return runEmit({
    config,
    system: CODE_EMIT_SYSTEM_PROMPT_V1,
    prompt: userPrompt,
    subject,
    promptVersion: `${EXPLORE_PROMPT_VERSION}+${CODE_EMIT_PROMPT_VERSION}`,
    gatherStoppedAtCap,
    // Fold the gather call's usage into the per-run aggregate (#292) and surface
    // the gather summary in the verbose failure diagnostic (#279).
    priorUsage: gatherUsage,
    gatherSummary: gathered.text,
  });
}
