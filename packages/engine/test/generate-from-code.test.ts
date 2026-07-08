import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { APICallError } from "ai";
import { flatGenerationSchema, generationSchemaCode } from "@snag-run/core";
import {
  generateFromCode,
  GenerateError,
  resetStrictCapabilityCache,
  ANTHROPIC_API_KEY_ENV,
  OPENAI_API_KEY_ENV,
  SNAG_API_KEY_ENV,
  SNAG_API_URL_ENV,
  SNAG_MODEL_ENV,
  SNAG_ADAPTER_ENV,
  SNAG_PROVIDER_NAME_ENV,
  DEFAULT_MODEL,
  DEFAULT_API_URL,
  CODE_EMIT_PROMPT_VERSION,
  EXPLORE_SCOPED_PROMPT_VERSION,
  PROMPT_VERSION,
  type GenerateObjectFn,
  type GenerateObjectLike,
  type GenerateTextFn,
  type GenerateTextLike,
} from "../src/index.js";

// generateFromCode is the agentic code-intake front-end (#83): phase-1 gather
// (generateText + the five read-only tools) → phase-2 emit through the SAME
// shared tail as the doc path, producing the SAME golden { nodes, edges }. This
// suite exercises the shared tail + subject/meta/resolution contract through
// generateFromCode without a live key; the gather-loop *liveness* contract lives
// in gather-loop.test.ts.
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

// A typed resolveModel spy capturing (apiKey, modelId, baseUrl, adapter) — lets
// the agentic path assert adapter/model selection threads through identically to
// the spec path (#84), without a real provider being constructed.
function spyResolveModel(): ReturnType<
  typeof vi.fn<
    (apiKey: string, modelId: string, baseUrl: string, adapter: string) => never
  >
> {
  return vi.fn<
    (apiKey: string, modelId: string, baseUrl: string, adapter: string) => never
  >(() => ({}) as never);
}

/** A fake phase-2 emit seam returning a fixed generation + usage. */
function fakeLLM(
  object: unknown,
  usage: GenerateObjectLike["usage"] = {
    inputTokens: 1200,
    outputTokens: 800,
    totalTokens: 2000,
  },
): GenerateObjectFn {
  // Strict detection (#247): the openai-adapter cases here exercise the agentic
  // routing/subject contract, not strict structured output. Simulate a route that
  // doesn't serve strict `response_format` (400) so the engine falls back to the
  // non-strict path and this fake returns the canonical golden object — identical
  // emit behaviour to before strict detection existed. (anthropic, the default,
  // never attempts strict, so its branch never throws here.)
  return vi.fn(async (args: { schema: unknown }) => {
    if (args.schema === flatGenerationSchema) {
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
    return { object, usage };
  });
}

/** A fake phase-1 gather seam: a converged exploration (2 steps, below the cap)
 * producing a gathered summary. */
function fakeGather(text = "gathered code context summary"): GenerateTextFn {
  return vi.fn(
    async (): Promise<GenerateTextLike> => ({
      text,
      steps: [{}, {}],
      finishReason: "stop",
    }),
  );
}

let tmpDir: string;
let codePath: string;

const PROVIDER_ENV_VARS = [
  ANTHROPIC_API_KEY_ENV,
  OPENAI_API_KEY_ENV,
  SNAG_API_KEY_ENV,
  SNAG_API_URL_ENV,
  SNAG_MODEL_ENV,
  SNAG_ADAPTER_ENV,
  SNAG_PROVIDER_NAME_ENV,
] as const;

let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "snag-code-"));
  codePath = join(tmpDir, "runner.ts");
  writeFileSync(
    codePath,
    "export function runner() {\n  return 42;\n}\n",
    "utf8",
  );
  savedEnv = {};
  for (const key of PROVIDER_ENV_VARS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  resetStrictCapabilityCache();
});

afterEach(() => {
  for (const key of PROVIDER_ENV_VARS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  vi.restoreAllMocks();
});

describe("generateFromCode — agentic gather through the shared emit tail", () => {
  it("a mocked gather+emit flows into a valid failure-map/v1 document", async () => {
    const doc = await generateFromCode(codePath, {
      apiKey: "test-key",
      generateTextFn: fakeGather(),
      generateObjectFn: fakeLLM(goldenGeneration),
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });

    expect(doc.schema).toBe("failure-map/v1");
    expect(doc.nodes.length).toBe(fixture.nodes.length);
    expect(doc.edges.length).toBe(fixture.edges.length);
  });

  it("sends the sourceRef-required code generation schema to the emit seam (#272)", async () => {
    const emit = fakeLLM(goldenGeneration);
    await generateFromCode(codePath, {
      apiKey: "test-key",
      generateTextFn: fakeGather(),
      generateObjectFn: emit,
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });
    // anthropic (default) never attempts strict, so the single emit call carries
    // the non-strict surface — and for a code intake that MUST be the variant
    // that requires sourceRef on failure nodes, not the optional doc surface.
    const schemas = vi.mocked(emit).mock.calls.map((c) => c[0].schema);
    expect(schemas).toContain(generationSchemaCode);
  });

  it("derives a code subject (kind=module, ref=path, title=basename)", async () => {
    const doc = await generateFromCode(codePath, {
      apiKey: "test-key",
      generateTextFn: fakeGather(),
      generateObjectFn: fakeLLM(goldenGeneration),
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });
    expect(doc.subject.kind).toBe("module");
    expect(doc.subject.ref).toBe(codePath);
    expect(doc.subject.title).toBe(basename(codePath));
  });

  it("soft-warns (never rejects) when a code-map failure node lacks a valid sourceRef (#272)", async () => {
    // The golden generation's failure nodes carry no sourceRef. On a code intake
    // (kind=module) that is the ungrounded-failure signal — flagged via onWarn,
    // but the document still assembles (soft, not a hard gate).
    const warnings: { code: string; nodeId?: string }[] = [];
    const doc = await generateFromCode(codePath, {
      apiKey: "test-key",
      generateTextFn: fakeGather(),
      generateObjectFn: fakeLLM(goldenGeneration),
      resolveModel: stubResolveModel,
      onWarn: (w) => warnings.push(w),
    });

    // Map still produced (soft enforcement)…
    expect(doc.schema).toBe("failure-map/v1");
    // …and every uncited failure node raised the warning.
    const uncited = warnings.filter((w) => w.code === "uncited-code-failure");
    const failureCount = doc.nodes.filter((n) => n.type === "failure").length;
    expect(uncited.length).toBe(failureCount);
    expect(failureCount).toBeGreaterThan(0);
  });

  it("feeds the agent's gathered summary into the emit (not raw file bytes)", async () => {
    const gather = fakeGather("SUMMARY: runner() returns 42; no boundaries.");
    const emit = fakeLLM(goldenGeneration);
    await generateFromCode(codePath, {
      apiKey: "test-key",
      generateTextFn: gather,
      generateObjectFn: emit,
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });
    expect(gather).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledTimes(1);
    const args = (emit as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    // the gathered summary is handed to the emit model
    expect(args.prompt).toContain("SUMMARY: runner()");
    // the emit prompt reuses the spec FMEA framing with the gathered-code preamble
    expect(args.system).toMatch(/FMEA/);
    expect(args.system).toMatch(/never propose redesigns/);
    expect(args.system).toMatch(/gathered code/i);
    expect(args.maxRetries).toBe(2);
  });

  it("hands the explore agent the supplied scope as the confined subject (#276)", async () => {
    const second = join(tmpDir, "helper.ts");
    writeFileSync(second, "export const HELPER = 1;\n", "utf8");
    const gather = fakeGather();
    await generateFromCode([codePath, second], {
      apiKey: "test-key",
      generateTextFn: gather,
      generateObjectFn: fakeLLM(goldenGeneration),
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });
    const args = (gather as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(args.prompt).toContain(codePath);
    expect(args.prompt).toContain(second);
    // the supplied files are the subject to map, not a launch point for
    // repo-wide exploration (#276).
    expect(args.prompt).toMatch(/do not range across the repository/);
  });

  it("stamps a namespaced code-intake promptVersion recording both stages", async () => {
    const doc = await generateFromCode(codePath, {
      apiKey: "test-key",
      generateTextFn: fakeGather(),
      generateObjectFn: fakeLLM(goldenGeneration),
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });
    expect(doc.meta.promptVersion).toContain(CODE_EMIT_PROMPT_VERSION);
    expect(doc.meta.promptVersion).toContain(EXPLORE_SCOPED_PROMPT_VERSION);
    expect(doc.meta.promptVersion).not.toBe(PROMPT_VERSION);
  });

  it("reuses the spec-path adapter/model resolution verbatim (anthropic default)", async () => {
    const doc = await generateFromCode(codePath, {
      apiKey: "test-key",
      generateTextFn: fakeGather(),
      generateObjectFn: fakeLLM(goldenGeneration),
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });
    expect(doc.meta.adapter).toBe("anthropic");
    expect(doc.meta.model).toBe(DEFAULT_MODEL);
    expect(doc.meta.apiUrl).toBe(DEFAULT_API_URL);
  });

  it("stamps subject.sourceSha when supplied (#54)", async () => {
    const doc = await generateFromCode(codePath, {
      apiKey: "test-key",
      sourceSha: "deadbeefcafe",
      generateTextFn: fakeGather(),
      generateObjectFn: fakeLLM(goldenGeneration),
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });
    expect(doc.subject.sourceSha).toBe("deadbeefcafe");
  });
});

describe("generateFromCode — empty scope", () => {
  it("rejects an empty path set with a file-path message — no gather, no emit", async () => {
    const gather = fakeGather();
    const emit = fakeLLM(goldenGeneration);
    await expect(
      generateFromCode([], {
        apiKey: "test-key",
        generateTextFn: gather,
        generateObjectFn: emit,
        resolveModel: stubResolveModel,
        onWarn: () => {},
      }),
    ).rejects.toThrow(/file path/i);
    expect(gather).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });
});

describe("generateFromCode — adapter/model threading (#84, identical to spec path)", () => {
  it("threads opts.adapter/opts.model through to the model resolver", async () => {
    const resolveModel = spyResolveModel();
    const doc = await generateFromCode(codePath, {
      apiKey: "test-key",
      adapter: "openai",
      model: "gpt-5",
      generateTextFn: fakeGather(),
      generateObjectFn: fakeLLM(goldenGeneration),
      resolveModel,
      onWarn: () => {},
    });
    // The gather (generateText) and emit (generateObject) phases both select via
    // the SAME resolved model: one resolveModel call, carrying opts.adapter/model.
    expect(resolveModel).toHaveBeenCalledTimes(1);
    expect(resolveModel.mock.calls[0]![1]).toBe("gpt-5"); // modelId
    expect(resolveModel.mock.calls[0]![3]).toBe("openai"); // adapter
    // And the same selection is stamped into meta (visible to a blind reader).
    expect(doc.meta.adapter).toBe("openai");
    expect(doc.meta.model).toBe("gpt-5");
  });

  it("model precedence: opts.model > SNAG_MODEL > adapter default", async () => {
    const resolveModel = spyResolveModel();
    // opts.model wins over SNAG_MODEL.
    process.env[SNAG_MODEL_ENV] = "env-model";
    await generateFromCode(codePath, {
      apiKey: "test-key",
      model: "opts-model",
      generateTextFn: fakeGather(),
      generateObjectFn: fakeLLM(goldenGeneration),
      resolveModel,
      onWarn: () => {},
    });
    expect(resolveModel.mock.calls[0]![1]).toBe("opts-model");

    // No opts.model → SNAG_MODEL wins over the adapter default.
    resolveModel.mockClear();
    await generateFromCode(codePath, {
      apiKey: "test-key",
      generateTextFn: fakeGather(),
      generateObjectFn: fakeLLM(goldenGeneration),
      resolveModel,
      onWarn: () => {},
    });
    expect(resolveModel.mock.calls[0]![1]).toBe("env-model");

    // Neither → the anthropic adapter default.
    resolveModel.mockClear();
    delete process.env[SNAG_MODEL_ENV];
    await generateFromCode(codePath, {
      apiKey: "test-key",
      generateTextFn: fakeGather(),
      generateObjectFn: fakeLLM(goldenGeneration),
      resolveModel,
      onWarn: () => {},
    });
    expect(resolveModel.mock.calls[0]![1]).toBe(DEFAULT_MODEL);
  });

  it("adapter precedence: opts.adapter > SNAG_ADAPTER > default", async () => {
    const resolveModel = spyResolveModel();
    // opts.adapter wins over SNAG_ADAPTER (model supplied so openai resolves).
    process.env[SNAG_ADAPTER_ENV] = "anthropic";
    await generateFromCode(codePath, {
      apiKey: "test-key",
      adapter: "openai",
      model: "gpt-5",
      generateTextFn: fakeGather(),
      generateObjectFn: fakeLLM(goldenGeneration),
      resolveModel,
      onWarn: () => {},
    });
    expect(resolveModel.mock.calls[0]![3]).toBe("openai");

    // No opts.adapter → SNAG_ADAPTER wins over the default.
    resolveModel.mockClear();
    process.env[SNAG_ADAPTER_ENV] = "openai";
    await generateFromCode(codePath, {
      apiKey: "test-key",
      model: "gpt-5",
      generateTextFn: fakeGather(),
      generateObjectFn: fakeLLM(goldenGeneration),
      resolveModel,
      onWarn: () => {},
    });
    expect(resolveModel.mock.calls[0]![3]).toBe("openai");

    // Neither → the anthropic default.
    resolveModel.mockClear();
    delete process.env[SNAG_ADAPTER_ENV];
    await generateFromCode(codePath, {
      apiKey: "test-key",
      generateTextFn: fakeGather(),
      generateObjectFn: fakeLLM(goldenGeneration),
      resolveModel,
      onWarn: () => {},
    });
    expect(resolveModel.mock.calls[0]![3]).toBe("anthropic");
  });

  it("selection is never inferred from the model id (a claude-* id keeps the openai adapter)", async () => {
    const resolveModel = spyResolveModel();
    // An anthropic-looking model id under the openai adapter stays openai — the
    // adapter is explicit, never guessed from the id (load-bearing once Bedrock
    // maps the same claude-* id to a second adapter, #40).
    const doc = await generateFromCode(codePath, {
      apiKey: "test-key",
      adapter: "openai",
      model: "claude-sonnet-4-6",
      generateTextFn: fakeGather(),
      generateObjectFn: fakeLLM(goldenGeneration),
      resolveModel,
      onWarn: () => {},
    });
    expect(resolveModel.mock.calls[0]![3]).toBe("openai");
    expect(doc.meta.adapter).toBe("openai");
  });
});

describe("generateFromCode — BYO-key + resolution errors (shared with spec path)", () => {
  it("throws a clear, actionable error when no key is present — no call", async () => {
    const gather = fakeGather();
    const emit = fakeLLM(goldenGeneration);
    await expect(
      generateFromCode(codePath, {
        generateTextFn: gather,
        generateObjectFn: emit,
        resolveModel: stubResolveModel,
        onWarn: () => {},
      }),
    ).rejects.toThrow(new RegExp(SNAG_API_KEY_ENV));
    expect(gather).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  it("rejects an unsupported adapter before any call (mentions #40)", async () => {
    const gather = fakeGather();
    const emit = fakeLLM(goldenGeneration);
    await expect(
      generateFromCode(codePath, {
        apiKey: "test-key",
        adapter: "bedrock",
        generateTextFn: gather,
        generateObjectFn: emit,
        resolveModel: stubResolveModel,
        onWarn: () => {},
      }),
    ).rejects.toThrow(/bedrock[\s\S]*#40|#40[\s\S]*bedrock/);
    expect(gather).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  it("surfaces a clear GenerateError when the gather seam throws", async () => {
    const gather: GenerateTextFn = vi.fn(async () => {
      throw new Error("boom");
    });
    const emit = fakeLLM(goldenGeneration);
    await expect(
      generateFromCode(codePath, {
        apiKey: "test-key",
        generateTextFn: gather,
        generateObjectFn: emit,
        resolveModel: stubResolveModel,
        onWarn: () => {},
      }),
    ).rejects.toBeInstanceOf(GenerateError);
    expect(emit).not.toHaveBeenCalled();
  });
});
