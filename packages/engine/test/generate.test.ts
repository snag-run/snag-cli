import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  APICallError,
  JSONParseError,
  NoObjectGeneratedError,
  TypeValidationError,
} from "ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  generate,
  isReasoningModel,
  FALLBACK_MODEL,
  GenerateError,
  resetStrictCapabilityCache,
  ANTHROPIC_API_KEY_ENV,
  OPENAI_API_KEY_ENV,
  OPENROUTER_API_KEY_ENV,
  OPENROUTER_API_URL,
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
  DEFAULT_ADAPTER,
  DEFAULT_MODEL,
  DEFAULT_API_URL,
  OPENAI_API_URL,
  PROMPT_VERSION,
  OVERSIZE_DOC_BYTES,
  type GenerateObjectFn,
  type GenerateObjectLike,
} from "../src/index.js";
import {
  DEFAULT_HARNESS,
  flatGenerationSchema,
  generationSchema,
  generationSchemaNoNumericBounds,
  type HarnessLogEvent,
  type LintWarning,
} from "@snag-run/core";

// Golden { nodes, edges } the model would produce — read from the spike.
const fixtureUrl = new URL(
  "../../../spikes/failure-map/failure-map.v1.json",
  import.meta.url,
);
const fixture = JSON.parse(readFileSync(fileURLToPath(fixtureUrl), "utf8")) as {
  nodes: unknown[];
  edges: unknown[];
};
const goldenGeneration = { nodes: fixture.nodes, edges: fixture.edges };

// A model resolver stub so no real provider is constructed and no key is needed.
const stubResolveModel = () => ({}) as never;

// A typed resolveModel spy capturing (apiKey, modelId, baseUrl, provider) —
// lets tests assert key/model/baseURL/provider passthrough without a real
// provider being constructed.
function spyResolveModel(): ReturnType<
  typeof vi.fn<
    (apiKey: string, modelId: string, baseUrl: string, adapter: string) => never
  >
> {
  return vi.fn<
    (apiKey: string, modelId: string, baseUrl: string, adapter: string) => never
  >(() => ({}) as never);
}

/**
 * Convert a canonical (discriminated-union) generation into the FLAT strict
 * surface the engine sends when it attempts strict structured output (#247):
 * every node carries all fields, failure-only fields nullable (populated for
 * `failure`, `null` otherwise). Lets the fake model a realistic strict response
 * for the strict path; the engine re-projects it via `normalizeFlatGeneration`.
 */
function toFlatGeneration(gen: unknown): unknown {
  const g = gen as { nodes?: unknown[]; edges?: unknown[] };
  if (!Array.isArray(g?.nodes) || !Array.isArray(g?.edges)) return gen;
  const nodes = g.nodes.map((raw) => {
    const n = raw as Record<string, unknown>;
    const failure = n.type === "failure";
    const ifFailure = (v: unknown) => (failure ? (v ?? null) : null);
    return {
      id: n.id,
      type: n.type,
      label: n.label,
      group: n.group ?? null,
      sourceRef: n.sourceRef ?? null,
      class: ifFailure(n.class),
      silent: ifFailure(n.silent),
      handled: ifFailure(n.handled),
      reviewWouldMiss: ifFailure(n.reviewWouldMiss),
      trigger: ifFailure(n.trigger),
      manifestation: ifFailure(n.manifestation),
      suggestedFix: ifFailure(n.suggestedFix),
      fixEffort: ifFailure(n.fixEffort),
      scores: ifFailure(n.scores),
    };
  });
  const edges = g.edges.map((raw) => {
    const e = raw as Record<string, unknown>;
    return { from: e.from, to: e.to, type: e.type, condition: e.condition ?? null };
  });
  return { nodes, edges };
}

/**
 * A fake LLM seam returning a fixed generation + usage. Schema-aware (#247): when
 * the engine sends the flat strict schema (the strict attempt), it returns the
 * flat-shaped object so the strict path succeeds exactly as a real strict-capable
 * endpoint would; otherwise it returns the canonical object unchanged.
 */
function fakeLLM(
  object: unknown,
  usage: GenerateObjectLike["usage"] = {
    inputTokens: 1200,
    outputTokens: 800,
    totalTokens: 2000,
  },
): GenerateObjectFn {
  return vi.fn(async (args: { schema: unknown }) => ({
    object: args.schema === flatGenerationSchema ? toFlatGeneration(object) : object,
    usage,
  }));
}

let tmpDir: string;
let docPath: string;

const PROVIDER_ENV_VARS = [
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
] as const;

// Snapshot + restore any provider env var a test touches, so cases stay isolated.
let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "snag-gen-"));
  docPath = join(tmpDir, "runner-protocol.md");
  writeFileSync(docPath, "# Runner Protocol v1\n\nA spec doc body.\n");
  savedEnv = {};
  for (const key of PROVIDER_ENV_VARS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  // Strict-capability detection is cached per-endpoint for the process (#247) —
  // clear it so one case's strict 400 doesn't suppress the strict attempt in the next.
  resetStrictCapabilityCache();
});

afterEach(() => {
  for (const key of PROVIDER_ENV_VARS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  vi.restoreAllMocks();
});

describe("generate — happy path through schema + envelope", () => {
  it("a mocked LLM response flows into a valid failure-map/v1 document", async () => {
    const doc = await generate(docPath, {
      apiKey: "test-key",
      generateObjectFn: fakeLLM(goldenGeneration),
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });

    expect(doc.schema).toBe("failure-map/v1");
    expect(doc.nodes.length).toBe(fixture.nodes.length);
    expect(doc.edges.length).toBe(fixture.edges.length);
  });

  it("derives subject from the doc (kind/ref/title from H1)", async () => {
    const doc = await generate(docPath, {
      apiKey: "test-key",
      generateObjectFn: fakeLLM(goldenGeneration),
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });
    expect(doc.subject.kind).toBe("document");
    expect(doc.subject.ref).toBe(docPath);
    expect(doc.subject.title).toBe("Runner Protocol v1");
  });

  it("passes the v0 system prompt and the generation schema to the seam", async () => {
    const seam = fakeLLM(goldenGeneration);
    await generate(docPath, {
      apiKey: "test-key",
      generateObjectFn: seam,
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });
    expect(seam).toHaveBeenCalledTimes(1);
    const args = (seam as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(args.system).toMatch(/Perform an FMEA/);
    expect(args.system).toMatch(/never propose redesigns/);
    expect(args.prompt).toMatch(/Runner Protocol v1/);
    expect(args.maxRetries).toBe(2);
    // the schema handed to the model is the generation surface
    expect(args.schema).toBeDefined();
  });

  it("passes temperature: 1 to the seam for a non-reasoning model (#76)", async () => {
    // Default anthropic model (claude-sonnet-4-6) is non-reasoning.
    const seam = fakeLLM(goldenGeneration);
    await generate(docPath, {
      apiKey: "test-key",
      generateObjectFn: seam,
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });
    expect(seam).toHaveBeenCalledTimes(1);
    const args = (seam as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(args.temperature).toBe(1);
  });

  it("OMITS temperature for an OpenAI reasoning model — it rejects the param (#119)", async () => {
    // openai/gpt-5.4-mini is a reasoning model; passing temperature broke a real run.
    const seam = fakeLLM(goldenGeneration);
    await generate(docPath, {
      apiKey: "test-key",
      adapter: "openai",
      model: "gpt-5.4-mini",
      generateObjectFn: seam,
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });
    expect(seam).toHaveBeenCalledTimes(1);
    const args = (seam as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect("temperature" in args).toBe(false);
    expect(args.temperature).toBeUndefined();
  });

  it("OMITS temperature for an openrouter-prefixed reasoning model (#119)", async () => {
    const seam = fakeLLM(goldenGeneration);
    await generate(docPath, {
      apiKey: "test-key",
      adapter: "openrouter",
      model: "openai/o3-mini",
      generateObjectFn: seam,
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });
    expect(seam).toHaveBeenCalledTimes(1);
    const args = (seam as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect("temperature" in args).toBe(false);
  });
});

describe("generate — explicit temperature override (#173)", () => {
  it("passes an explicit opts.temperature (0) to the seam for a non-reasoning model", async () => {
    const seam = fakeLLM(goldenGeneration);
    await generate(docPath, {
      apiKey: "test-key",
      adapter: "anthropic",
      model: "claude-sonnet-4-6",
      temperature: 0,
      generateObjectFn: seam,
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });
    const args = (seam as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(args.temperature).toBe(0);
  });

  it("falls back to SNAG_TEMPERATURE env when opts.temperature is absent", async () => {
    process.env[SNAG_TEMPERATURE_ENV] = "0.3";
    const seam = fakeLLM(goldenGeneration);
    await generate(docPath, {
      apiKey: "test-key",
      generateObjectFn: seam,
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });
    const args = (seam as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(args.temperature).toBe(0.3);
  });

  it("opts.temperature wins over SNAG_TEMPERATURE env (precedence)", async () => {
    process.env[SNAG_TEMPERATURE_ENV] = "0.9";
    const seam = fakeLLM(goldenGeneration);
    await generate(docPath, {
      apiKey: "test-key",
      temperature: 0,
      generateObjectFn: seam,
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });
    const args = (seam as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(args.temperature).toBe(0);
  });

  it("ignores a non-numeric SNAG_TEMPERATURE env (falls back to the default of 1)", async () => {
    process.env[SNAG_TEMPERATURE_ENV] = "warm";
    const seam = fakeLLM(goldenGeneration);
    await generate(docPath, {
      apiKey: "test-key",
      generateObjectFn: seam,
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });
    const args = (seam as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(args.temperature).toBe(1);
  });

  it("ignores an out-of-range SNAG_TEMPERATURE env (treated as unset, like the flag's up-front reject)", async () => {
    process.env[SNAG_TEMPERATURE_ENV] = "5";
    const seam = fakeLLM(goldenGeneration);
    await generate(docPath, {
      apiKey: "test-key",
      generateObjectFn: seam,
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });
    const args = (seam as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    // Out-of-range env never reaches the provider; falls back to the default of 1.
    expect(args.temperature).toBe(1);
  });

  it("OMITS an explicit temperature for a reasoning model and warns (guard fires, no error)", async () => {
    const seam = fakeLLM(goldenGeneration);
    const warnings: LintWarning[] = [];
    const doc = await generate(docPath, {
      apiKey: "test-key",
      adapter: "openai",
      model: "gpt-5.4-mini",
      temperature: 0,
      generateObjectFn: seam,
      resolveModel: stubResolveModel,
      onWarn: (w) => warnings.push(w),
    });
    const args = (seam as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect("temperature" in args).toBe(false);
    expect(doc.meta.temperature).toBeUndefined();
    expect(warnings.map((w) => w.code)).toContain("temperature-ignored");
  });
});

describe("generate — explicit maxOutputTokens (#234)", () => {
  it("sends the engine default (16000) when neither opts nor env is set", async () => {
    const seam = fakeLLM(goldenGeneration);
    const doc = await generate(docPath, {
      apiKey: "test-key",
      generateObjectFn: seam,
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });
    const args = (seam as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(args.maxOutputTokens).toBe(16000);
    expect(doc.meta.maxOutputTokens).toBe(16000);
  });

  it("passes an explicit opts.maxOutputTokens to the seam", async () => {
    const seam = fakeLLM(goldenGeneration);
    await generate(docPath, {
      apiKey: "test-key",
      maxOutputTokens: 8000,
      generateObjectFn: seam,
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });
    const args = (seam as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(args.maxOutputTokens).toBe(8000);
  });

  it("falls back to SNAG_MAX_OUTPUT_TOKENS env when opts is absent", async () => {
    process.env[SNAG_MAX_OUTPUT_TOKENS_ENV] = "12000";
    const seam = fakeLLM(goldenGeneration);
    await generate(docPath, {
      apiKey: "test-key",
      generateObjectFn: seam,
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });
    const args = (seam as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(args.maxOutputTokens).toBe(12000);
  });

  it("opts.maxOutputTokens wins over SNAG_MAX_OUTPUT_TOKENS env (precedence)", async () => {
    process.env[SNAG_MAX_OUTPUT_TOKENS_ENV] = "12000";
    const seam = fakeLLM(goldenGeneration);
    await generate(docPath, {
      apiKey: "test-key",
      maxOutputTokens: 8000,
      generateObjectFn: seam,
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });
    const args = (seam as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(args.maxOutputTokens).toBe(8000);
  });

  it("ignores a non-integer SNAG_MAX_OUTPUT_TOKENS env (falls back to the default)", async () => {
    process.env[SNAG_MAX_OUTPUT_TOKENS_ENV] = "12.5";
    const seam = fakeLLM(goldenGeneration);
    await generate(docPath, {
      apiKey: "test-key",
      generateObjectFn: seam,
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });
    const args = (seam as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(args.maxOutputTokens).toBe(16000);
  });

  it("ignores a non-numeric SNAG_MAX_OUTPUT_TOKENS env (falls back to the default)", async () => {
    process.env[SNAG_MAX_OUTPUT_TOKENS_ENV] = "lots";
    const seam = fakeLLM(goldenGeneration);
    await generate(docPath, {
      apiKey: "test-key",
      generateObjectFn: seam,
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });
    const args = (seam as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(args.maxOutputTokens).toBe(16000);
  });

  it("ignores a zero/negative SNAG_MAX_OUTPUT_TOKENS env (falls back to the default)", async () => {
    for (const bad of ["0", "-1"]) {
      process.env[SNAG_MAX_OUTPUT_TOKENS_ENV] = bad;
      const seam = fakeLLM(goldenGeneration);
      await generate(docPath, {
        apiKey: "test-key",
        generateObjectFn: seam,
        resolveModel: stubResolveModel,
        onWarn: () => {},
      });
      const args = (seam as ReturnType<typeof vi.fn>).mock.calls[0]![0];
      expect(args.maxOutputTokens).toBe(16000);
    }
  });

  it("ignores an out-of-range SNAG_MAX_OUTPUT_TOKENS env (falls back to the default)", async () => {
    process.env[SNAG_MAX_OUTPUT_TOKENS_ENV] = "500000";
    const seam = fakeLLM(goldenGeneration);
    await generate(docPath, {
      apiKey: "test-key",
      generateObjectFn: seam,
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });
    const args = (seam as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(args.maxOutputTokens).toBe(16000);
  });

  it("stamps meta.maxOutputTokens with the applied value", async () => {
    const doc = await generate(docPath, {
      apiKey: "test-key",
      maxOutputTokens: 8000,
      generateObjectFn: fakeLLM(goldenGeneration),
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });
    expect(doc.meta.maxOutputTokens).toBe(8000);
  });

  it("sends the budget even for a reasoning model (unlike temperature)", async () => {
    const seam = fakeLLM(goldenGeneration);
    const doc = await generate(docPath, {
      apiKey: "test-key",
      adapter: "openai",
      model: "gpt-5.4-mini",
      generateObjectFn: seam,
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });
    const args = (seam as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(args.maxOutputTokens).toBe(16000);
    expect(doc.meta.maxOutputTokens).toBe(16000);
  });
});

describe("isReasoningModel — pattern match (#119)", () => {
  it("flags gpt-5.x and o-series families, bare and provider-prefixed", () => {
    for (const id of [
      "gpt-5",
      "gpt-5.4-mini",
      "gpt-5-mini",
      "GPT-5",
      "openai/gpt-5.4-mini",
      "o1",
      "o1-mini",
      "o3",
      "o4-mini",
      "openai/o3",
    ]) {
      expect(isReasoningModel(id)).toBe(true);
    }
  });

  it("does NOT flag non-reasoning models that accept temperature", () => {
    for (const id of [
      "claude-sonnet-4-6",
      "claude-opus-4-8",
      "gpt-4o",
      "gpt-4.1",
      "gpt-3.5-turbo",
      "openai/gpt-4o",
      "anthropic/claude-3.5-sonnet",
    ]) {
      expect(isReasoningModel(id)).toBe(false);
    }
  });
});

describe("generate — meta stamping (provenance)", () => {
  it("stamps adapter, model, promptVersion, tokenUsage, and timestamps", async () => {
    const doc = await generate(docPath, {
      apiKey: "test-key",
      generateObjectFn: fakeLLM(goldenGeneration, {
        inputTokens: 1200,
        outputTokens: 800,
        totalTokens: 2000,
      }),
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });

    expect(doc.meta.adapter).toBe("anthropic");
    expect(doc.meta.model).toBe(DEFAULT_MODEL);
    expect(doc.meta.promptVersion).toBe(PROMPT_VERSION);
    expect(doc.meta.engineVersion).toBe("0.0.0");
    expect(doc.meta.tokenUsage).toEqual({
      input: 1200,
      output: 800,
      total: 2000,
    });
    expect(() => new Date(doc.meta.generatedAt).toISOString()).not.toThrow();
  });

  it("stamps meta.temperature with the applied value (#173)", async () => {
    const doc = await generate(docPath, {
      apiKey: "test-key",
      adapter: "anthropic",
      model: "claude-sonnet-4-6",
      temperature: 0,
      generateObjectFn: fakeLLM(goldenGeneration),
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });
    expect(doc.meta.temperature).toBe(0);
  });

  it("stamps the engine-default temperature (1) when no override is given (#173)", async () => {
    const doc = await generate(docPath, {
      apiKey: "test-key",
      generateObjectFn: fakeLLM(goldenGeneration),
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });
    expect(doc.meta.temperature).toBe(1);
  });

  it("omits meta.temperature for a reasoning model (none applied) (#173)", async () => {
    const doc = await generate(docPath, {
      apiKey: "test-key",
      adapter: "openai",
      model: "gpt-5.4-mini",
      generateObjectFn: fakeLLM(goldenGeneration),
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });
    expect(doc.meta.temperature).toBeUndefined();
  });

  it("omits meta.providerName when no vendor label is supplied", async () => {
    const doc = await generate(docPath, {
      apiKey: "test-key",
      generateObjectFn: fakeLLM(goldenGeneration),
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });
    expect(doc.meta.providerName).toBeUndefined();
  });

  it("stamps meta.providerName from opts.providerName (Langfuse vendor label)", async () => {
    const doc = await generate(docPath, {
      apiKey: "test-key",
      providerName: "Anthropic",
      generateObjectFn: fakeLLM(goldenGeneration),
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });
    expect(doc.meta.providerName).toBe("Anthropic");
  });

  it("reads providerName from SNAG_PROVIDER_NAME when not passed explicitly", async () => {
    process.env[SNAG_PROVIDER_NAME_ENV] = "OpenRouter";
    const doc = await generate(docPath, {
      apiKey: "test-key",
      generateObjectFn: fakeLLM(goldenGeneration),
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });
    expect(doc.meta.providerName).toBe("OpenRouter");
  });

  it("defaults meta.harness to snag when none is declared (#297)", async () => {
    const doc = await generate(docPath, {
      apiKey: "test-key",
      generateObjectFn: fakeLLM(goldenGeneration),
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });
    expect(doc.meta.harness).toBe(DEFAULT_HARNESS);
    expect(doc.meta.harness).toBe("snag");
  });

  it("stamps meta.harness from opts.harness (#297)", async () => {
    const doc = await generate(docPath, {
      apiKey: "test-key",
      harness: "claude-code",
      generateObjectFn: fakeLLM(goldenGeneration),
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });
    expect(doc.meta.harness).toBe("claude-code");
  });

  it("reads harness from SNAG_HARNESS when not passed explicitly (#297)", async () => {
    process.env[SNAG_HARNESS_ENV] = "codex";
    const doc = await generate(docPath, {
      apiKey: "test-key",
      generateObjectFn: fakeLLM(goldenGeneration),
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });
    expect(doc.meta.harness).toBe("codex");
  });

  it("opts.harness wins over SNAG_HARNESS env (precedence) (#297)", async () => {
    process.env[SNAG_HARNESS_ENV] = "codex";
    const doc = await generate(docPath, {
      apiKey: "test-key",
      harness: "claude-code",
      generateObjectFn: fakeLLM(goldenGeneration),
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });
    expect(doc.meta.harness).toBe("claude-code");
  });

  it("rejects an unknown SNAG_HARNESS value with a clear error (#297)", async () => {
    process.env[SNAG_HARNESS_ENV] = "cursor";
    await expect(
      generate(docPath, {
        apiKey: "test-key",
        generateObjectFn: fakeLLM(goldenGeneration),
        resolveModel: stubResolveModel,
        onWarn: () => {},
      }),
    ).rejects.toThrow(/Harness "cursor" is not recognised/);
  });

  it("stamps subject.sourceSha when opts.sourceSha is supplied (#54)", async () => {
    const doc = await generate(docPath, {
      apiKey: "test-key",
      sourceSha: "deadbeefcafe",
      generateObjectFn: fakeLLM(goldenGeneration),
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });
    expect(doc.subject.sourceSha).toBe("deadbeefcafe");
  });

  it("omits subject.sourceSha when opts.sourceSha is absent (engine stays git-free)", async () => {
    const doc = await generate(docPath, {
      apiKey: "test-key",
      generateObjectFn: fakeLLM(goldenGeneration),
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });
    expect(doc.subject.sourceSha).toBeUndefined();
  });

  it("honors a custom model override (provider stays anthropic)", async () => {
    const doc = await generate(docPath, {
      apiKey: "test-key",
      model: "claude-opus-4-8",
      generateObjectFn: fakeLLM(goldenGeneration),
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });
    expect(doc.meta.adapter).toBe("anthropic");
    expect(doc.meta.model).toBe("claude-opus-4-8");
  });

  it("derives total from input+output when the provider omits totalTokens", async () => {
    const doc = await generate(docPath, {
      apiKey: "test-key",
      generateObjectFn: fakeLLM(goldenGeneration, {
        inputTokens: 10,
        outputTokens: 5,
        totalTokens: undefined,
      }),
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });
    expect(doc.meta.tokenUsage).toEqual({ input: 10, output: 5, total: 15 });
  });

  it("coerces missing usage fields to zero (never NaN/negative)", async () => {
    const doc = await generate(docPath, {
      apiKey: "test-key",
      generateObjectFn: fakeLLM(goldenGeneration, {}),
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });
    expect(doc.meta.tokenUsage).toEqual({ input: 0, output: 0, total: 0 });
  });
});

describe("generate — token-usage logging (#292)", () => {
  it("emits an emit usage event and a run aggregate equal to it on the doc path", async () => {
    const events: HarnessLogEvent[] = [];
    await generate(docPath, {
      apiKey: "test-key",
      generateObjectFn: fakeLLM(goldenGeneration, {
        inputTokens: 1200,
        outputTokens: 800,
        totalTokens: 2000,
      }),
      resolveModel: stubResolveModel,
      onWarn: () => {},
      onLog: (e) => events.push(e),
    });

    const usage = events.filter((e) => e.phase === "usage");
    // The doc path makes one LLM call: an `emit` usage event + a `run`
    // aggregate (no gather call to fold in), no `gather` usage event.
    expect(usage.map((e) => e.call)).toEqual(["emit", "run"]);
    expect(usage.find((e) => e.call === "emit")!.tokenUsage).toEqual({
      input: 1200,
      output: 800,
      total: 2000,
    });
    // Aggregate equals the single emit call on the doc path.
    expect(usage.find((e) => e.call === "run")!.tokenUsage).toEqual({
      input: 1200,
      output: 800,
      total: 2000,
    });
  });

  it("coerces absent provider usage counts to zero in the logged events", async () => {
    const events: HarnessLogEvent[] = [];
    await generate(docPath, {
      apiKey: "test-key",
      generateObjectFn: fakeLLM(goldenGeneration, {}),
      resolveModel: stubResolveModel,
      onWarn: () => {},
      onLog: (e) => events.push(e),
    });
    const run = events.find(
      (e) => e.phase === "usage" && e.call === "run",
    )!;
    expect(run.tokenUsage).toEqual({ input: 0, output: 0, total: 0 });
  });
});

describe("generate — invalid LLM output is rejected by the schema", () => {
  it("throws GenerateError when the model emits a dangling edge", async () => {
    const broken = {
      nodes: [{ id: "a", type: "step", label: "A" }],
      edges: [{ from: "a", to: "ghost", type: "happy" }],
    };
    await expect(
      generate(docPath, {
        apiKey: "test-key",
        generateObjectFn: fakeLLM(broken),
        resolveModel: stubResolveModel,
        onWarn: () => {},
      }),
    ).rejects.toBeInstanceOf(GenerateError);
  });

  it("throws GenerateError when the model emits a malformed failure node", async () => {
    const broken = {
      nodes: [
        { id: "f_x", type: "failure", label: "boom" /* missing FMEA fields */ },
      ],
      edges: [],
    };
    await expect(
      generate(docPath, {
        apiKey: "test-key",
        generateObjectFn: fakeLLM(broken),
        resolveModel: stubResolveModel,
        onWarn: () => {},
      }),
    ).rejects.toBeInstanceOf(GenerateError);
  });
});

describe("generate — structured-output schema selection by provider (#231, #247)", () => {
  // Strict detection (#247): "detect" adapters (openai/openrouter) attempt the
  // FLAT strict schema first; on a strict 400 the engine falls back to the
  // non-strict schema — bounded for providers that accept integer minimum/maximum,
  // bounds-free for OpenAI-compatible gateways that reject them (#231). anthropic
  // structures output via tool-use, so it never attempts strict.

  // Capture every schema the seam was handed, in call order. `rejectStrict`
  // simulates an endpoint whose route refuses the strict `response_format`.
  function schemasSentTo(
    opts: Parameters<typeof generate>[1],
    rejectStrict = false,
  ): Promise<unknown[]> {
    const seam: GenerateObjectFn = vi.fn(async (args: { schema: unknown }) => {
      const isStrict = args.schema === flatGenerationSchema;
      if (rejectStrict && isStrict) {
        throw new APICallError({
          message: "Bad Request",
          url: "https://gateway.example/v1/chat/completions",
          requestBodyValues: {},
          statusCode: 400,
          responseBody: JSON.stringify({
            error: {
              message: "Invalid schema for response_format: 'oneOf' is not permitted.",
            },
          }),
          isRetryable: false,
        });
      }
      return {
        object: isStrict ? toFlatGeneration(goldenGeneration) : goldenGeneration,
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      };
    });
    return generate(docPath, {
      apiKey: "test-key",
      generateObjectFn: seam,
      resolveModel: stubResolveModel,
      onWarn: () => {},
      ...opts,
    }).then(() =>
      (seam as ReturnType<typeof vi.fn>).mock.calls.map((c) => c![0].schema),
    );
  }

  it("anthropic never attempts strict — sends only the BOUNDED schema", async () => {
    expect(await schemasSentTo({ adapter: "anthropic" })).toEqual([
      generationSchema,
    ]);
  });

  it("openai/openrouter attempt the FLAT strict schema first (#247)", async () => {
    const [first] = await schemasSentTo({ adapter: "openai", model: "gpt-4.1" });
    expect(first).toBe(flatGenerationSchema);
  });

  it("falls back to the BOUNDED schema for first-party OpenAI when strict is rejected", async () => {
    const schemas = await schemasSentTo(
      { adapter: "openai", model: "gpt-4.1" },
      true,
    );
    expect(schemas[0]).toBe(flatGenerationSchema);
    expect(schemas.at(-1)).toBe(generationSchema);
  });

  it("falls back to the BOUNDS-FREE schema for an OpenAI gateway (AssemblyAI) when strict is rejected", async () => {
    const schemas = await schemasSentTo(
      {
        adapter: "openai",
        model: "claude-sonnet-4-6",
        apiUrl: "https://llm-gateway.assemblyai.com/v1",
      },
      true,
    );
    expect(schemas.at(-1)).toBe(generationSchemaNoNumericBounds);
  });

  it("falls back to the BOUNDS-FREE schema for openrouter when strict is rejected", async () => {
    const schemas = await schemasSentTo(
      { adapter: "openrouter", model: "anthropic/claude-sonnet-4-5" },
      true,
    );
    expect(schemas.at(-1)).toBe(generationSchemaNoNumericBounds);
  });
});

describe("generate — strict capability is detected once and cached per endpoint (#247)", () => {
  const url = "https://llm-gateway.assemblyai.com/v1";
  const rejectStrictSeam = (): GenerateObjectFn =>
    vi.fn(async (a: { schema: unknown }) => {
      if (a.schema === flatGenerationSchema) {
        throw new APICallError({
          message: "Bad Request",
          url: `${url}/chat/completions`,
          requestBodyValues: {},
          statusCode: 400,
          responseBody: JSON.stringify({
            error: { message: "'oneOf' is not permitted" },
          }),
          isRetryable: false,
        });
      }
      return {
        object: goldenGeneration,
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      };
    });
  const opts = {
    apiKey: "k",
    adapter: "openai",
    model: "claude-sonnet-4-6",
    apiUrl: url,
    resolveModel: stubResolveModel,
    onWarn: () => {},
  } as const;
  const schemasOf = (seam: GenerateObjectFn) =>
    (seam as ReturnType<typeof vi.fn>).mock.calls.map((c) => c![0].schema);

  it("first map attempts strict then falls back; a second map to the same endpoint skips strict", async () => {
    const seam1 = rejectStrictSeam();
    await generate(docPath, { ...opts, generateObjectFn: seam1 });
    // First map: strict (flat) attempt rejected → non-strict fallback.
    expect(schemasOf(seam1)).toContain(flatGenerationSchema);

    const seam2 = rejectStrictSeam();
    await generate(docPath, { ...opts, generateObjectFn: seam2 });
    // Second map to the SAME endpoint: cached unsupported → strict not re-attempted.
    expect(schemasOf(seam2)).not.toContain(flatGenerationSchema);
  });
});

describe("generate — provider API errors surface the response body (#231)", () => {
  // A 400 from an OpenAI-compatible gateway (AssemblyAI, OpenRouter, …): the
  // *reason* lives in responseBody, which `String(cause)` drops — leaving an
  // undiagnosable "AI_APICallError: Bad Request". The engine must inline the
  // status code + body so the failure is self-explanatory.
  function fakeApiError(): GenerateObjectFn {
    return vi.fn(async () => {
      throw new APICallError({
        message: "Bad Request",
        url: "https://llm-gateway.assemblyai.com/v1/chat/completions",
        requestBodyValues: {},
        statusCode: 400,
        responseBody: JSON.stringify({
          error: { message: "response_format json_schema is not supported" },
        }),
        isRetryable: false,
      });
    });
  }

  it("inlines the HTTP status and response body into the GenerateError", async () => {
    await expect(
      generate(docPath, {
        apiKey: "test-key",
        adapter: "openai",
        model: "claude-sonnet-4-6",
        apiUrl: "https://llm-gateway.assemblyai.com/v1",
        generateObjectFn: fakeApiError(),
        resolveModel: stubResolveModel,
        onWarn: () => {},
      }),
    ).rejects.toThrow(
      /Generation call failed:.*Bad Request.*HTTP 400.*response_format json_schema is not supported/s,
    );
  });

  it("is still a GenerateError (preserves the existing error type)", async () => {
    await expect(
      generate(docPath, {
        apiKey: "test-key",
        adapter: "openai",
        model: "claude-sonnet-4-6",
        apiUrl: "https://llm-gateway.assemblyai.com/v1",
        generateObjectFn: fakeApiError(),
        resolveModel: stubResolveModel,
        onWarn: () => {},
      }),
    ).rejects.toBeInstanceOf(GenerateError);
  });
});

// A fake LLM seam that rejects with the given error, simulating the AI SDK
// surfacing a terminal failure after maxRetries.
function rejectingLLM(error: unknown): GenerateObjectFn {
  return vi.fn(async () => {
    throw error;
  });
}

describe("generate — NoObjectGeneratedError surfacing (#234)", () => {
  it("surfaces a TRUNCATED message when finishReason is 'length'", async () => {
    const error = new NoObjectGeneratedError({
      message: "No object generated.",
      text: "x".repeat(4096),
      finishReason: "length",
      response: undefined as never,
      usage: undefined as never,
    });

    await expect(
      generate(docPath, {
        apiKey: "test-key",
        generateObjectFn: rejectingLLM(error),
        resolveModel: stubResolveModel,
        onWarn: () => {},
      }),
    ).rejects.toThrow(/truncated.*4096 characters.*cut off/s);
  });

  it("surfaces a TRUNCATED message when the inner cause is a JSON parse error", async () => {
    const error = new NoObjectGeneratedError({
      message: "No object generated.",
      cause: new JSONParseError({ text: "{ partial", cause: new Error("eof") }),
      text: "{ partial",
      // No finishReason "length" — truncation is inferred from the parse error.
      finishReason: "stop",
      response: undefined as never,
      usage: undefined as never,
    });

    await expect(
      generate(docPath, {
        apiKey: "test-key",
        generateObjectFn: rejectingLLM(error),
        resolveModel: stubResolveModel,
        onWarn: () => {},
      }),
    ).rejects.toThrow(/truncated.*cut off before valid JSON/s);
  });

  it("surfaces the GENERIC 'try the fallback model' message for a non-truncation failure", async () => {
    const error = new NoObjectGeneratedError({
      message: "No object generated.",
      text: "{}",
      // Model stopped cleanly but never produced schema-valid output.
      finishReason: "stop",
      response: undefined as never,
      usage: undefined as never,
    });

    await expect(
      generate(docPath, {
        apiKey: "test-key",
        generateObjectFn: rejectingLLM(error),
        resolveModel: stubResolveModel,
        onWarn: () => {},
      }),
    ).rejects.toThrow(
      new RegExp(`schema-valid Snag Map.*${FALLBACK_MODEL.replace(/-/g, "-")}`, "s"),
    );
  });

  it("surfaces the failing schema-validation issues (path: message) when the cause chain carries Zod issues", async () => {
    // NoObjectGenerated → TypeValidation → ZodError, the shape `generateObject`
    // throws when retries exhaust on schema-invalid output. The surfaced
    // message must name the failing field/node so H1 (missing required
    // sourceRef) is distinguishable from H2 (a dangling-edge/over-gen reject).
    const zodError = {
      issues: [
        {
          path: ["nodes", 7, "sourceRef"],
          message: "Invalid input: expected string, received undefined",
        },
        { path: ["edges", 3, "to"], message: "dangling edge endpoint" },
      ],
    };
    const error = new NoObjectGeneratedError({
      message: "No object generated.",
      cause: new TypeValidationError({ value: {}, cause: zodError }),
      text: "{}",
      finishReason: "stop",
      response: undefined as never,
      usage: undefined as never,
    });

    await expect(
      generate(docPath, {
        apiKey: "test-key",
        generateObjectFn: rejectingLLM(error),
        resolveModel: stubResolveModel,
        onWarn: () => {},
      }),
    ).rejects.toThrow(
      /failed these schema checks:[\s\S]*nodes\.7\.sourceRef[\s\S]*edges\.3\.to/,
    );
  });

  it("preserves { cause } on the thrown GenerateError for the truncation branch", async () => {
    const inner = new NoObjectGeneratedError({
      message: "No object generated.",
      text: "x".repeat(10),
      finishReason: "length",
      response: undefined as never,
      usage: undefined as never,
    });

    await expect(
      generate(docPath, {
        apiKey: "test-key",
        generateObjectFn: rejectingLLM(inner),
        resolveModel: stubResolveModel,
        onWarn: () => {},
      }),
    ).rejects.toSatisfy(
      (e: unknown) => e instanceof GenerateError && e.cause === inner,
    );
  });

  it("emits an emit-failure diagnostic carrying the rejected object before throwing (#279)", async () => {
    const rejected = '{ "nodes": [ { "id": "a" } ], "edges": [] }';
    const error = new NoObjectGeneratedError({
      message: "No object generated.",
      text: rejected,
      finishReason: "stop",
      response: undefined as never,
      usage: undefined as never,
    });

    const events: HarnessLogEvent[] = [];
    await expect(
      generate(docPath, {
        apiKey: "test-key",
        generateObjectFn: rejectingLLM(error),
        resolveModel: stubResolveModel,
        onWarn: () => {},
        onLog: (e) => events.push(e),
      }),
    ).rejects.toBeInstanceOf(GenerateError);

    const failure = events.find((e) => e.phase === "emit-failure");
    expect(failure).toBeDefined();
    expect(failure!.rejectedObject).toBe(rejected);
    // The doc path has no gather, so no gather summary is attached.
    expect(failure!.gatherSummary).toBeUndefined();
  });

  it("caps a runaway rejected object in the emit-failure diagnostic (#279)", async () => {
    const error = new NoObjectGeneratedError({
      message: "No object generated.",
      text: "x".repeat(10_000),
      finishReason: "stop",
      response: undefined as never,
      usage: undefined as never,
    });

    const events: HarnessLogEvent[] = [];
    await expect(
      generate(docPath, {
        apiKey: "test-key",
        generateObjectFn: rejectingLLM(error),
        resolveModel: stubResolveModel,
        onWarn: () => {},
        onLog: (e) => events.push(e),
      }),
    ).rejects.toBeInstanceOf(GenerateError);

    const failure = events.find((e) => e.phase === "emit-failure")!;
    // Capped well under the raw 10k length, with an ellipsis marker.
    expect(failure.rejectedObject!.length).toBeLessThan(10_000);
    expect(failure.rejectedObject!.endsWith("…")).toBe(true);
  });
});

describe("generate — BYO-key handling", () => {
  it("throws a clear, actionable error when no key is present (mentions SNAG_API_KEY)", async () => {
    const seam = fakeLLM(goldenGeneration);
    await expect(
      generate(docPath, {
        generateObjectFn: seam,
        resolveModel: stubResolveModel,
        onWarn: () => {},
      }),
    ).rejects.toThrow(new RegExp(SNAG_API_KEY_ENV));
    // it fails *before* any LLM call
    expect(seam).not.toHaveBeenCalled();
  });

  it("the missing-key error still notes ANTHROPIC_API_KEY is accepted", async () => {
    await expect(
      generate(docPath, {
        generateObjectFn: fakeLLM(goldenGeneration),
        resolveModel: stubResolveModel,
        onWarn: () => {},
      }),
    ).rejects.toThrow(new RegExp(ANTHROPIC_API_KEY_ENV));
  });

  it("reads SNAG_API_KEY from the environment when not passed explicitly", async () => {
    process.env[SNAG_API_KEY_ENV] = "snag-env-key";
    const doc = await generate(docPath, {
      generateObjectFn: fakeLLM(goldenGeneration),
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });
    expect(doc.schema).toBe("failure-map/v1");
  });

  it("falls back to legacy ANTHROPIC_API_KEY when SNAG_API_KEY is absent", async () => {
    process.env[ANTHROPIC_API_KEY_ENV] = "legacy-key";
    const doc = await generate(docPath, {
      generateObjectFn: fakeLLM(goldenGeneration),
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });
    expect(doc.schema).toBe("failure-map/v1");
  });

  it("key precedence: opts.apiKey > SNAG_API_KEY > ANTHROPIC_API_KEY", async () => {
    process.env[SNAG_API_KEY_ENV] = "snag-key";
    process.env[ANTHROPIC_API_KEY_ENV] = "anthropic-key";
    const resolveModel = spyResolveModel();

    // opts wins over both env vars
    await generate(docPath, {
      apiKey: "opts-key",
      generateObjectFn: fakeLLM(goldenGeneration),
      resolveModel,
      onWarn: () => {},
    });
    expect(resolveModel.mock.calls[0]![0]).toBe("opts-key");

    // with no opts, SNAG_API_KEY wins over ANTHROPIC_API_KEY
    resolveModel.mockClear();
    await generate(docPath, {
      generateObjectFn: fakeLLM(goldenGeneration),
      resolveModel,
      onWarn: () => {},
    });
    expect(resolveModel.mock.calls[0]![0]).toBe("snag-key");
  });
});

describe("generate — base URL (apiUrl) resolution", () => {
  // resolveModel is (apiKey, modelId, baseUrl) — assert the baseURL passthrough.
  it("defaults baseURL to DEFAULT_API_URL and stamps meta.apiUrl", async () => {
    const resolveModel = spyResolveModel();
    const doc = await generate(docPath, {
      apiKey: "test-key",
      generateObjectFn: fakeLLM(goldenGeneration),
      resolveModel,
      onWarn: () => {},
    });
    expect(resolveModel.mock.calls[0]![2]).toBe(DEFAULT_API_URL);
    expect(doc.meta.apiUrl).toBe(DEFAULT_API_URL);
  });

  it("reads SNAG_API_URL from the environment", async () => {
    process.env[SNAG_API_URL_ENV] = "https://proxy.example.com/v1";
    const resolveModel = spyResolveModel();
    const doc = await generate(docPath, {
      apiKey: "test-key",
      generateObjectFn: fakeLLM(goldenGeneration),
      resolveModel,
      onWarn: () => {},
    });
    expect(resolveModel.mock.calls[0]![2]).toBe("https://proxy.example.com/v1");
    expect(doc.meta.apiUrl).toBe("https://proxy.example.com/v1");
  });

  it("apiUrl precedence: opts.apiUrl > SNAG_API_URL > DEFAULT_API_URL", async () => {
    process.env[SNAG_API_URL_ENV] = "https://env.example.com/v1";
    const resolveModel = spyResolveModel();
    const doc = await generate(docPath, {
      apiKey: "test-key",
      apiUrl: "https://opts.example.com/v1",
      generateObjectFn: fakeLLM(goldenGeneration),
      resolveModel,
      onWarn: () => {},
    });
    expect(resolveModel.mock.calls[0]![2]).toBe("https://opts.example.com/v1");
    expect(doc.meta.apiUrl).toBe("https://opts.example.com/v1");
  });

  it("reads the per-adapter base-URL env (ANTHROPIC_API_URL) for the active adapter", async () => {
    process.env[ANTHROPIC_API_URL_ENV] = "https://gw.anthropic.example/v1";
    const resolveModel = spyResolveModel();
    const doc = await generate(docPath, {
      apiKey: "test-key",
      generateObjectFn: fakeLLM(goldenGeneration),
      resolveModel,
      onWarn: () => {},
    });
    expect(resolveModel.mock.calls[0]![2]).toBe("https://gw.anthropic.example/v1");
    expect(doc.meta.apiUrl).toBe("https://gw.anthropic.example/v1");
  });

  it("apiUrl precedence: SNAG_API_URL (generic) > <adapter>_API_URL > default", async () => {
    process.env[SNAG_API_URL_ENV] = "https://generic.example/v1";
    process.env[ANTHROPIC_API_URL_ENV] = "https://per-adapter.example/v1";
    const resolveModel = spyResolveModel();
    const doc = await generate(docPath, {
      apiKey: "test-key",
      generateObjectFn: fakeLLM(goldenGeneration),
      resolveModel,
      onWarn: () => {},
    });
    expect(resolveModel.mock.calls[0]![2]).toBe("https://generic.example/v1");
    expect(doc.meta.apiUrl).toBe("https://generic.example/v1");
  });

  it("per-adapter base-URL envs are isolated — OPENAI_API_URL doesn't touch the anthropic default", async () => {
    // Set only the openai URL; the default anthropic run must ignore it.
    process.env[OPENAI_API_URL_ENV] = "https://gw.openai.example/v1";
    const resolveModel = spyResolveModel();
    const doc = await generate(docPath, {
      apiKey: "test-key",
      generateObjectFn: fakeLLM(goldenGeneration),
      resolveModel,
      onWarn: () => {},
    });
    expect(resolveModel.mock.calls[0]![2]).toBe(DEFAULT_API_URL);
    expect(doc.meta.apiUrl).toBe(DEFAULT_API_URL);
  });

  it("uses <adapter>_API_URL for the matching adapter (openai)", async () => {
    process.env[OPENAI_API_URL_ENV] = "https://gw.openai.example/v1";
    const resolveModel = spyResolveModel();
    const doc = await generate(docPath, {
      apiKey: "test-key",
      adapter: "openai",
      model: "gpt-5",
      generateObjectFn: fakeLLM(goldenGeneration),
      resolveModel,
      onWarn: () => {},
    });
    expect(resolveModel.mock.calls[0]![2]).toBe("https://gw.openai.example/v1");
    expect(doc.meta.apiUrl).toBe("https://gw.openai.example/v1");
  });
});

describe("generate — model resolution", () => {
  it("reads SNAG_MODEL from the environment", async () => {
    process.env[SNAG_MODEL_ENV] = "claude-opus-4-8";
    const doc = await generate(docPath, {
      apiKey: "test-key",
      generateObjectFn: fakeLLM(goldenGeneration),
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });
    expect(doc.meta.model).toBe("claude-opus-4-8");
  });

  it("model precedence: opts.model > SNAG_MODEL > DEFAULT_MODEL", async () => {
    process.env[SNAG_MODEL_ENV] = "env-model";
    const doc = await generate(docPath, {
      apiKey: "test-key",
      model: "opts-model",
      generateObjectFn: fakeLLM(goldenGeneration),
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });
    expect(doc.meta.model).toBe("opts-model");
  });

  it("defaults the model to DEFAULT_MODEL when nothing is set", async () => {
    const doc = await generate(docPath, {
      apiKey: "test-key",
      generateObjectFn: fakeLLM(goldenGeneration),
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });
    expect(doc.meta.model).toBe(DEFAULT_MODEL);
  });
});

describe("generate — provider registry (anthropic + openai)", () => {
  it("DEFAULT_ADAPTER is anthropic and stamps meta.adapter when unset", async () => {
    const doc = await generate(docPath, {
      apiKey: "test-key",
      generateObjectFn: fakeLLM(goldenGeneration),
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });
    expect(DEFAULT_ADAPTER).toBe("anthropic");
    expect(doc.meta.adapter).toBe("anthropic");
  });

  it("accepts SNAG_ADAPTER=anthropic (default path unchanged)", async () => {
    process.env[SNAG_ADAPTER_ENV] = "anthropic";
    const resolveModel = spyResolveModel();
    const doc = await generate(docPath, {
      apiKey: "test-key",
      generateObjectFn: fakeLLM(goldenGeneration),
      resolveModel,
      onWarn: () => {},
    });
    expect(doc.meta.adapter).toBe("anthropic");
    expect(doc.meta.model).toBe(DEFAULT_MODEL);
    expect(doc.meta.apiUrl).toBe(DEFAULT_API_URL);
    // provider is passed through to the resolver (4th arg)
    expect(resolveModel.mock.calls[0]![3]).toBe("anthropic");
  });

  it("routes to openai when a model is supplied (provider + baseURL + model passthrough)", async () => {
    const resolveModel = spyResolveModel();
    const doc = await generate(docPath, {
      apiKey: "test-key",
      adapter: "openai",
      model: "gpt-5",
      generateObjectFn: fakeLLM(goldenGeneration),
      resolveModel,
      onWarn: () => {},
    });
    expect(resolveModel).toHaveBeenCalledTimes(1);
    const [apiKey, modelId, baseUrl, adapter] = resolveModel.mock.calls[0]!;
    expect(apiKey).toBe("test-key");
    expect(modelId).toBe("gpt-5");
    expect(baseUrl).toBe(OPENAI_API_URL);
    expect(adapter).toBe("openai");
    // meta provenance reflects the openai routing
    expect(doc.meta.adapter).toBe("openai");
    expect(doc.meta.model).toBe("gpt-5");
    expect(doc.meta.apiUrl).toBe(OPENAI_API_URL);
  });

  it("openai via SNAG_ADAPTER + SNAG_MODEL routes correctly", async () => {
    process.env[SNAG_ADAPTER_ENV] = "openai";
    process.env[SNAG_MODEL_ENV] = "gpt-5-mini";
    const resolveModel = spyResolveModel();
    const doc = await generate(docPath, {
      apiKey: "test-key",
      generateObjectFn: fakeLLM(goldenGeneration),
      resolveModel,
      onWarn: () => {},
    });
    expect(resolveModel.mock.calls[0]![1]).toBe("gpt-5-mini");
    expect(resolveModel.mock.calls[0]![3]).toBe("openai");
    expect(doc.meta.adapter).toBe("openai");
    expect(doc.meta.model).toBe("gpt-5-mini");
  });

  it("openai without a model throws a clear error and does NOT call the seam", async () => {
    const seam = fakeLLM(goldenGeneration);
    const resolveModel = spyResolveModel();
    await expect(
      generate(docPath, {
        apiKey: "test-key",
        adapter: "openai",
        generateObjectFn: seam,
        resolveModel,
        onWarn: () => {},
      }),
    ).rejects.toThrow(/SNAG_MODEL[\s\S]*openai|openai[\s\S]*SNAG_MODEL/);
    expect(seam).not.toHaveBeenCalled();
    expect(resolveModel).not.toHaveBeenCalled();
  });

  it("openai falls back to OPENAI_API_KEY when SNAG_API_KEY is absent", async () => {
    process.env[OPENAI_API_KEY_ENV] = "sk-openai";
    const resolveModel = spyResolveModel();
    await generate(docPath, {
      adapter: "openai",
      model: "gpt-5",
      generateObjectFn: fakeLLM(goldenGeneration),
      resolveModel,
      onWarn: () => {},
    });
    expect(resolveModel.mock.calls[0]![0]).toBe("sk-openai");
  });

  it("openai does NOT pick up ANTHROPIC_API_KEY as its key fallback", async () => {
    process.env[ANTHROPIC_API_KEY_ENV] = "anthropic-key";
    const seam = fakeLLM(goldenGeneration);
    await expect(
      generate(docPath, {
        adapter: "openai",
        model: "gpt-5",
        generateObjectFn: seam,
        resolveModel: stubResolveModel,
        onWarn: () => {},
      }),
    ).rejects.toThrow(new RegExp(OPENAI_API_KEY_ENV));
    expect(seam).not.toHaveBeenCalled();
  });

  it("anthropic does NOT pick up OPENAI_API_KEY as its key fallback", async () => {
    process.env[OPENAI_API_KEY_ENV] = "sk-openai";
    const seam = fakeLLM(goldenGeneration);
    await expect(
      generate(docPath, {
        generateObjectFn: seam,
        resolveModel: stubResolveModel,
        onWarn: () => {},
      }),
    ).rejects.toThrow(new RegExp(ANTHROPIC_API_KEY_ENV));
    expect(seam).not.toHaveBeenCalled();
  });

  it("throws a clear GenerateError for an unsupported provider (bedrock) — no LLM call", async () => {
    const seam = fakeLLM(goldenGeneration);
    const resolveModel = spyResolveModel();
    await expect(
      generate(docPath, {
        apiKey: "test-key",
        adapter: "bedrock",
        generateObjectFn: seam,
        resolveModel,
        onWarn: () => {},
      }),
    ).rejects.toThrow(GenerateError);
    expect(seam).not.toHaveBeenCalled();
    expect(resolveModel).not.toHaveBeenCalled();
  });

  it("the unsupported-provider error mentions the provider and issue #40", async () => {
    await expect(
      generate(docPath, {
        apiKey: "test-key",
        adapter: "bedrock",
        generateObjectFn: fakeLLM(goldenGeneration),
        resolveModel: stubResolveModel,
        onWarn: () => {},
      }),
    ).rejects.toThrow(/bedrock[\s\S]*#40|#40[\s\S]*bedrock/);
  });

  it("throws when SNAG_ADAPTER is an unsupported value (no LLM call)", async () => {
    process.env[SNAG_ADAPTER_ENV] = "cohere";
    const seam = fakeLLM(goldenGeneration);
    await expect(
      generate(docPath, {
        apiKey: "test-key",
        generateObjectFn: seam,
        resolveModel: stubResolveModel,
        onWarn: () => {},
      }),
    ).rejects.toThrow(GenerateError);
    expect(seam).not.toHaveBeenCalled();
  });

  // Regression test for #70: OpenAI strict structured-output mode requires
  // every property listed in `required` + `additionalProperties:false`, but the
  // generation schema has intentional .optional() fields. The engine must
  // disable strict mode for the openai adapter so those fields are accepted.
  it("openai strict attempt passes strictJsonSchema:true with the flat schema (#247)", async () => {
    const seam = fakeLLM(goldenGeneration);
    await generate(docPath, {
      apiKey: "test-key",
      adapter: "openai",
      model: "gpt-4o",
      generateObjectFn: seam,
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });
    const args = (seam as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(args.schema).toBe(flatGenerationSchema);
    expect(args.providerOptions?.openai?.strictJsonSchema).toBe(true);
  });

  it("openai non-strict fallback keeps strictJsonSchema:false so OpenAI accepts the optional fields (#70)", async () => {
    // A strict-incapable openai route: the engine falls back to the non-strict
    // path, which must opt OUT of strict JSON schema (group/sourceRef/condition/
    // fixEffort are optional and would otherwise be rejected).
    const seam: GenerateObjectFn = vi.fn(async (a: { schema: unknown }) => {
      if (a.schema === flatGenerationSchema) {
        throw new APICallError({
          message: "Bad Request",
          url: "https://gateway.example/v1/chat/completions",
          requestBodyValues: {},
          statusCode: 400,
          responseBody: JSON.stringify({
            error: { message: "'oneOf' is not permitted" },
          }),
          isRetryable: false,
        });
      }
      return {
        object: goldenGeneration,
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      };
    });
    await generate(docPath, {
      apiKey: "test-key",
      adapter: "openai",
      model: "gpt-4o",
      generateObjectFn: seam,
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });
    const fallback = (seam as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0];
    expect(fallback.schema).not.toBe(flatGenerationSchema);
    expect(fallback.providerOptions?.openai?.strictJsonSchema).toBe(false);
  });

  it("anthropic adapter does NOT pass openai strictJsonSchema override", async () => {
    const seam = fakeLLM(goldenGeneration);
    await generate(docPath, {
      apiKey: "test-key",
      generateObjectFn: seam,
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });
    expect(seam).toHaveBeenCalledTimes(1);
    const args = (seam as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    // anthropic path: no openai-specific providerOptions at all
    expect(args.providerOptions?.openai).toBeUndefined();
  });

  // Regression test for #203: the openai adapter must build the
  // chat-completions model (`.chat()` → `openai.chat`), NOT the default
  // Responses-API model (`openai.responses` → POST /responses). OpenAI itself
  // serves both, but OpenAI-compatible gateways (AssemblyAI, OpenRouter, …)
  // implement only /chat/completions and 404 on /responses. These two cases
  // run the REAL resolveModel so the actual provider surface is exercised.
  const providerOf = (seam: GenerateObjectFn): string | undefined => {
    const model = (seam as ReturnType<typeof vi.fn>).mock.calls[0]![0].model as {
      provider?: string;
    };
    return model.provider;
  };

  it("openai adapter builds the chat-completions surface, not Responses (#203)", async () => {
    const seam = fakeLLM(goldenGeneration);
    await generate(docPath, {
      apiKey: "test-key",
      adapter: "openai",
      model: "claude-sonnet-4-6",
      apiUrl: "https://llm-gateway.assemblyai.com/v1",
      generateObjectFn: seam,
      // no resolveModel override — exercise the real adapter registry
      onWarn: () => {},
    });
    expect(providerOf(seam)).toBe("openai.chat");
  });

  it("openrouter adapter builds the chat-completions surface, not Responses (#203)", async () => {
    const seam = fakeLLM(goldenGeneration);
    await generate(docPath, {
      apiKey: "test-key",
      adapter: "openrouter",
      model: "anthropic/claude-sonnet-4-5",
      generateObjectFn: seam,
      onWarn: () => {},
    });
    expect(providerOf(seam)).toBe("openai.chat");
  });
});

describe("generate — intake guard: reject non-text / non-UTF-8 input (#58)", () => {
  it("rejects a NUL-containing binary buffer with a GenerateError naming the file — no LLM call", async () => {
    // a tiny "binary" blob with NUL bytes
    writeFileSync(docPath, Buffer.from([0x00, 0x01, 0x02, 0x00, 0xff]));
    const seam = fakeLLM(goldenGeneration);
    await expect(
      generate(docPath, {
        apiKey: "test-key",
        generateObjectFn: seam,
        resolveModel: stubResolveModel,
        onWarn: () => {},
      }),
    ).rejects.toThrow(new RegExp(docPath.replace(/[/\\.]/g, "\\$&")));
    expect(seam).not.toHaveBeenCalled();
  });

  it("rejects a PDF (binary signature, no NUL) before any LLM call", async () => {
    // %PDF-1.7 header then plausible ASCII — no NUL, caught by the signature sniff
    writeFileSync(docPath, Buffer.from("%PDF-1.7\nsome text body\n", "latin1"));
    const seam = fakeLLM(goldenGeneration);
    await expect(
      generate(docPath, {
        apiKey: "test-key",
        generateObjectFn: seam,
        resolveModel: stubResolveModel,
        onWarn: () => {},
      }),
    ).rejects.toBeInstanceOf(GenerateError);
    expect(seam).not.toHaveBeenCalled();
  });

  it("rejects mojibake (wrong-encoding decode produces many replacement chars)", async () => {
    // Latin-1 bytes (0x80-0xFF) that are invalid UTF-8 → a high U+FFFD ratio
    writeFileSync(docPath, Buffer.from(new Array(64).fill(0x80)));
    const seam = fakeLLM(goldenGeneration);
    await expect(
      generate(docPath, {
        apiKey: "test-key",
        generateObjectFn: seam,
        resolveModel: stubResolveModel,
        onWarn: () => {},
      }),
    ).rejects.toBeInstanceOf(GenerateError);
    expect(seam).not.toHaveBeenCalled();
  });

  it("accepts a normal UTF-8 document with unicode content (happy path unchanged)", async () => {
    writeFileSync(
      docPath,
      "# Café Spec ☕\n\nFlow with emoji 🚀 and accents — naïve façade.\n",
      "utf8",
    );
    const seam = fakeLLM(goldenGeneration);
    const warnings: LintWarning[] = [];
    const doc = await generate(docPath, {
      apiKey: "test-key",
      generateObjectFn: seam,
      resolveModel: stubResolveModel,
      onWarn: (w) => warnings.push(w),
    });
    expect(doc.schema).toBe("failure-map/v1");
    expect(seam).toHaveBeenCalledTimes(1);
    // unicode content passes the prompt unmangled
    const args = (seam as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(args.prompt).toContain("Café");
    expect(args.prompt).toContain("🚀");
    // no oversize warning for a small doc
    expect(warnings.some((w) => w.code === "oversize-document")).toBe(false);
  });
});

describe("generate — intake guard: oversize document soft warning (#58)", () => {
  it("warns via onWarn but still generates when the doc crosses OVERSIZE_DOC_BYTES", async () => {
    // a valid-UTF-8 doc just over the threshold
    writeFileSync(docPath, "x".repeat(OVERSIZE_DOC_BYTES + 1), "utf8");
    const seam = fakeLLM(goldenGeneration);
    const warnings: LintWarning[] = [];
    const doc = await generate(docPath, {
      apiKey: "test-key",
      generateObjectFn: seam,
      resolveModel: stubResolveModel,
      onWarn: (w) => warnings.push(w),
    });
    expect(doc.schema).toBe("failure-map/v1");
    // generation still proceeded
    expect(seam).toHaveBeenCalledTimes(1);
    const oversize = warnings.find((w) => w.code === "oversize-document");
    expect(oversize).toBeDefined();
    expect(oversize!.message).toMatch(/context window/i);
  });

  it("does not warn for a document at/under the threshold", async () => {
    writeFileSync(docPath, "x".repeat(OVERSIZE_DOC_BYTES), "utf8");
    const warnings: LintWarning[] = [];
    await generate(docPath, {
      apiKey: "test-key",
      generateObjectFn: fakeLLM(goldenGeneration),
      resolveModel: stubResolveModel,
      onWarn: (w) => warnings.push(w),
    });
    expect(warnings.some((w) => w.code === "oversize-document")).toBe(false);
  });
});

describe("generate — soft lint is logged, not fatal", () => {
  it("reports warnings via onWarn but still returns the document", async () => {
    // an orphan failure node trips orphan-failure (renderable -> warn, not throw)
    const withOrphan = {
      nodes: [
        { id: "a", type: "step", label: "A" },
        { id: "b", type: "terminal", label: "Done" },
        {
          id: "f_orphan",
          type: "failure",
          label: "orphaned snag",
          class: "server",
          silent: false,
          handled: false,
          reviewWouldMiss: true,
          trigger: "t",
          manifestation: "m",
          suggestedFix: "fix",
          scores: { severity: 3, frequency: 2, detection: 4 },
        },
      ],
      edges: [{ from: "a", to: "b", type: "happy" }],
    };
    const warnings: LintWarning[] = [];
    const doc = await generate(docPath, {
      apiKey: "test-key",
      generateObjectFn: fakeLLM(withOrphan),
      resolveModel: stubResolveModel,
      onWarn: (w) => warnings.push(w),
    });
    expect(doc.schema).toBe("failure-map/v1");
    expect(warnings.some((w) => w.code === "orphan-failure")).toBe(true);
  });
});

describe("generate — openrouter adapter (#67)", () => {
  it("routes to openrouter when adapter='openrouter' with a model slug (key + baseURL + model passthrough)", async () => {
    const resolveModel = spyResolveModel();
    const doc = await generate(docPath, {
      apiKey: "or-test-key",
      adapter: "openrouter",
      model: "anthropic/claude-sonnet-4-5",
      generateObjectFn: fakeLLM(goldenGeneration),
      resolveModel,
      onWarn: () => {},
    });
    expect(resolveModel).toHaveBeenCalledTimes(1);
    const [apiKey, modelId, baseUrl, adapter] = resolveModel.mock.calls[0]!;
    expect(apiKey).toBe("or-test-key");
    expect(modelId).toBe("anthropic/claude-sonnet-4-5");
    expect(baseUrl).toBe(OPENROUTER_API_URL);
    expect(adapter).toBe("openrouter");
    // meta provenance reflects the openrouter routing
    expect(doc.meta.adapter).toBe("openrouter");
    expect(doc.meta.model).toBe("anthropic/claude-sonnet-4-5");
    expect(doc.meta.apiUrl).toBe(OPENROUTER_API_URL);
  });

  it("openrouter via SNAG_ADAPTER + SNAG_MODEL routes correctly", async () => {
    process.env[SNAG_ADAPTER_ENV] = "openrouter";
    process.env[SNAG_MODEL_ENV] = "openai/gpt-4o";
    const resolveModel = spyResolveModel();
    const doc = await generate(docPath, {
      apiKey: "or-env-key",
      generateObjectFn: fakeLLM(goldenGeneration),
      resolveModel,
      onWarn: () => {},
    });
    expect(resolveModel.mock.calls[0]![1]).toBe("openai/gpt-4o");
    expect(resolveModel.mock.calls[0]![2]).toBe(OPENROUTER_API_URL);
    expect(resolveModel.mock.calls[0]![3]).toBe("openrouter");
    expect(doc.meta.adapter).toBe("openrouter");
    expect(doc.meta.model).toBe("openai/gpt-4o");
  });

  it("openrouter without a model throws a clear error and does NOT call the seam", async () => {
    const seam = fakeLLM(goldenGeneration);
    const resolveModel = spyResolveModel();
    await expect(
      generate(docPath, {
        apiKey: "or-test-key",
        adapter: "openrouter",
        generateObjectFn: seam,
        resolveModel,
        onWarn: () => {},
      }),
    ).rejects.toThrow(/SNAG_MODEL[\s\S]*openrouter|openrouter[\s\S]*SNAG_MODEL/);
    expect(seam).not.toHaveBeenCalled();
    expect(resolveModel).not.toHaveBeenCalled();
  });

  it("missing OPENROUTER_API_KEY fails fast with a distinct, actionable error — no LLM call", async () => {
    const seam = fakeLLM(goldenGeneration);
    await expect(
      generate(docPath, {
        // no apiKey, no SNAG_API_KEY, no OPENROUTER_API_KEY in env
        adapter: "openrouter",
        model: "anthropic/claude-sonnet-4-5",
        generateObjectFn: seam,
        resolveModel: stubResolveModel,
        onWarn: () => {},
      }),
    ).rejects.toThrow(new RegExp(OPENROUTER_API_KEY_ENV));
    expect(seam).not.toHaveBeenCalled();
  });

  it("falls back to OPENROUTER_API_KEY when SNAG_API_KEY is absent", async () => {
    process.env[OPENROUTER_API_KEY_ENV] = "sk-or-fallback";
    const resolveModel = spyResolveModel();
    await generate(docPath, {
      adapter: "openrouter",
      model: "anthropic/claude-sonnet-4-5",
      generateObjectFn: fakeLLM(goldenGeneration),
      resolveModel,
      onWarn: () => {},
    });
    expect(resolveModel.mock.calls[0]![0]).toBe("sk-or-fallback");
  });

  it("openrouter does NOT pick up ANTHROPIC_API_KEY or OPENAI_API_KEY as its key fallback", async () => {
    process.env[ANTHROPIC_API_KEY_ENV] = "anthropic-key";
    process.env[OPENAI_API_KEY_ENV] = "openai-key";
    const seam = fakeLLM(goldenGeneration);
    await expect(
      generate(docPath, {
        adapter: "openrouter",
        model: "anthropic/claude-sonnet-4-5",
        generateObjectFn: seam,
        resolveModel: stubResolveModel,
        onWarn: () => {},
      }),
    ).rejects.toThrow(new RegExp(OPENROUTER_API_KEY_ENV));
    expect(seam).not.toHaveBeenCalled();
  });

  it("openrouter appears in SUPPORTED_ADAPTERS", () => {
    expect(SUPPORTED_ADAPTERS).toContain("openrouter");
  });

  it("the unsupported-adapter error for a different adapter lists openrouter", async () => {
    await expect(
      generate(docPath, {
        apiKey: "test-key",
        adapter: "cohere",
        model: "some-model",
        generateObjectFn: fakeLLM(goldenGeneration),
        resolveModel: stubResolveModel,
        onWarn: () => {},
      }),
    ).rejects.toThrow(/openrouter/);
  });

  it("SNAG_API_KEY takes priority over OPENROUTER_API_KEY for openrouter adapter", async () => {
    process.env[SNAG_API_KEY_ENV] = "snag-key";
    process.env[OPENROUTER_API_KEY_ENV] = "or-key";
    const resolveModel = spyResolveModel();
    await generate(docPath, {
      adapter: "openrouter",
      model: "anthropic/claude-sonnet-4-5",
      generateObjectFn: fakeLLM(goldenGeneration),
      resolveModel,
      onWarn: () => {},
    });
    expect(resolveModel.mock.calls[0]![0]).toBe("snag-key");
  });

  it("stamping: adapter + model from openrouter appear in map meta provenance", async () => {
    const doc = await generate(docPath, {
      apiKey: "or-test-key",
      adapter: "openrouter",
      model: "meta-llama/llama-3.3-70b-instruct",
      generateObjectFn: fakeLLM(goldenGeneration, {
        inputTokens: 500,
        outputTokens: 300,
        totalTokens: 800,
      }),
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });
    expect(doc.meta.adapter).toBe("openrouter");
    expect(doc.meta.model).toBe("meta-llama/llama-3.3-70b-instruct");
    expect(doc.meta.apiUrl).toBe(OPENROUTER_API_URL);
    expect(doc.meta.tokenUsage).toEqual({ input: 500, output: 300, total: 800 });
  });
});
