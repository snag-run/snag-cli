import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  generateFromCapability,
  GenerateError,
  GATHER_STEP_CAP,
  ANTHROPIC_API_KEY_ENV,
  OPENAI_API_KEY_ENV,
  SNAG_API_KEY_ENV,
  SNAG_API_URL_ENV,
  SNAG_MODEL_ENV,
  SNAG_ADAPTER_ENV,
  SNAG_PROVIDER_NAME_ENV,
  CODE_EMIT_PROMPT_VERSION,
  EXPLORE_PROMPT_VERSION,
  type GenerateObjectFn,
  type GenerateObjectLike,
  type GenerateTextFn,
  type GenerateTextLike,
} from "../src/index.js";
import type { LintWarning } from "@snag-run/core";

// generateFromCapability is the by-name DISCOVERY path (#85): scope is NOT
// supplied — the agent discovers the files via the read-only tools, and that
// discovered file set becomes the auditable subject.ref. This suite drives the
// gather + emit seams with fakes (no live key) and asserts the discovery
// contract: kind=capability, title=typed name, ref=discovered flat file list.
const fixtureUrl = new URL(
  "../../../spikes/failure-map/failure-map.v1.json",
  import.meta.url,
);
const fixture = JSON.parse(readFileSync(fileURLToPath(fixtureUrl), "utf8")) as {
  nodes: unknown[];
  edges: unknown[];
};
const goldenGeneration = { nodes: fixture.nodes, edges: fixture.edges };

const stubResolveModel = () => ({}) as never;

/** A fake phase-2 emit seam returning the golden generation + usage. */
function fakeEmit(
  object: unknown = goldenGeneration,
  usage: GenerateObjectLike["usage"] = {
    inputTokens: 1200,
    outputTokens: 800,
    totalTokens: 2000,
  },
): GenerateObjectFn {
  return vi.fn(async () => ({ object, usage }));
}

/** A fake DISCOVER gather seam: a converged exploration that "read" `files`. */
function fakeDiscover(
  files: readonly string[],
  text = "discovered: the capability spans these files",
  finishReason = "stop",
  stepCount = 3,
): GenerateTextFn {
  return vi.fn(
    async (): Promise<GenerateTextLike> => ({
      text,
      steps: Array.from({ length: stepCount }, () => ({})),
      finishReason,
      files,
    }),
  );
}

let tmpDir: string;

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
  tmpDir = mkdtempSync(join(tmpdir(), "snag-cap-"));
  writeFileSync(join(tmpDir, "a.ts"), "export const a = 1;\n", "utf8");
  savedEnv = {};
  for (const key of PROVIDER_ENV_VARS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(() => {
  for (const key of PROVIDER_ENV_VARS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  vi.restoreAllMocks();
});

describe("generateFromCapability — by-name discovery", () => {
  it("emits a map with kind=capability, title=typed name, ref=discovered file set", async () => {
    const doc = await generateFromCapability("user authentication", {
      apiKey: "test-key",
      root: tmpDir,
      generateTextFn: fakeDiscover([
        "src/login.ts",
        "src/session.ts",
        "src/token.ts",
      ]),
      generateObjectFn: fakeEmit(),
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });

    expect(doc.schema).toBe("failure-map/v1");
    expect(doc.subject.kind).toBe("capability");
    // title is the name the user typed — never the model's
    expect(doc.subject.title).toBe("user authentication");
    // ref is the auditable flat file list the agent discovered
    expect(doc.subject.ref).toBe(
      "src/login.ts, src/session.ts, src/token.ts",
    );
  });

  it("derives ref from the gather run's discovered files, de-duplicated + ordered", async () => {
    const doc = await generateFromCapability("checkout", {
      apiKey: "test-key",
      root: tmpDir,
      // the agent re-read a file — the audit list de-dupes, first-seen order
      generateTextFn: fakeDiscover([
        "src/cart.ts",
        "src/pay.ts",
        "src/cart.ts",
      ]),
      generateObjectFn: fakeEmit(),
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });
    expect(doc.subject.ref).toBe("src/cart.ts, src/pay.ts");
  });

  it("omits ref entirely when the agent discovered no files", async () => {
    const doc = await generateFromCapability("ghost capability", {
      apiKey: "test-key",
      root: tmpDir,
      generateTextFn: fakeDiscover([]),
      generateObjectFn: fakeEmit(),
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });
    expect(doc.subject.kind).toBe("capability");
    expect(doc.subject.ref).toBeUndefined();
  });

  it("runs discovery with NO supplied scope — the prompt names the capability, not paths", async () => {
    const discover = fakeDiscover(["src/x.ts"]);
    await generateFromCapability("payment flow", {
      apiKey: "test-key",
      root: tmpDir,
      generateTextFn: discover,
      generateObjectFn: fakeEmit(),
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });
    const args = (discover as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    // discovery prompt: names the capability and tells the agent to discover it
    expect(args.prompt).toContain("payment flow");
    expect(args.prompt).toMatch(/discover/i);
    expect(args.prompt).not.toMatch(/supplied scope/i);
    // still handed the five read-only tools + the stop condition
    expect(Object.keys(args.tools).sort()).toEqual(
      ["git_diff", "git_log", "glob", "grep", "read"].sort(),
    );
    expect(args.stopWhen).toBeDefined();
  });

  it("feeds the agent's gathered summary into the shared emit tail", async () => {
    const emit = fakeEmit();
    await generateFromCapability("auth", {
      apiKey: "test-key",
      root: tmpDir,
      generateTextFn: fakeDiscover(["src/auth.ts"], "SUMMARY: auth boundary at the DB"),
      generateObjectFn: emit,
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });
    const args = (emit as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(args.prompt).toContain("SUMMARY: auth boundary");
    expect(args.system).toMatch(/FMEA/);
    expect(args.system).toMatch(/gathered code/i);
  });

  it("stamps the namespaced code-intake promptVersion (both stages)", async () => {
    const doc = await generateFromCapability("billing", {
      apiKey: "test-key",
      root: tmpDir,
      generateTextFn: fakeDiscover(["src/billing.ts"]),
      generateObjectFn: fakeEmit(),
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });
    expect(doc.meta.promptVersion).toContain(EXPLORE_PROMPT_VERSION);
    expect(doc.meta.promptVersion).toContain(CODE_EMIT_PROMPT_VERSION);
  });

  it("at the step ceiling still emits a map and stamps the degrade flag (no throw)", async () => {
    const warnings: LintWarning[] = [];
    const doc = await generateFromCapability("sprawling capability", {
      apiKey: "test-key",
      root: tmpDir,
      generateTextFn: fakeDiscover(
        ["src/a.ts"],
        "partial discovery",
        "tool-calls",
        GATHER_STEP_CAP,
      ),
      generateObjectFn: fakeEmit(),
      resolveModel: stubResolveModel,
      onWarn: (w) => warnings.push(w),
    });
    expect(doc.schema).toBe("failure-map/v1");
    expect(doc.meta.gatherStoppedAtCap).toBe(true);
    expect(warnings.some((w) => w.code === "gather-incomplete")).toBe(true);
  });
});

describe("generateFromCapability — input + key guards", () => {
  it("rejects an empty/blank capability name before any call", async () => {
    const discover = fakeDiscover(["x"]);
    const emit = fakeEmit();
    await expect(
      generateFromCapability("   ", {
        apiKey: "test-key",
        root: tmpDir,
        generateTextFn: discover,
        generateObjectFn: emit,
        resolveModel: stubResolveModel,
        onWarn: () => {},
      }),
    ).rejects.toThrow(/capability name/i);
    expect(discover).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  it("rejects a blank name BEFORE resolving config — no key/model needed", async () => {
    // No apiKey, no resolveModel: if name-validation ran after resolveConfig
    // this would throw the missing-key error instead of the invalid-name one.
    const discover = fakeDiscover(["x"]);
    const emit = fakeEmit();
    await expect(
      generateFromCapability("   ", {
        root: tmpDir,
        generateTextFn: discover,
        generateObjectFn: emit,
        onWarn: () => {},
      }),
    ).rejects.toThrow(/capability name/i);
    expect(discover).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  it("throws a clear key error when no key is present — no call", async () => {
    const discover = fakeDiscover(["x"]);
    await expect(
      generateFromCapability("auth", {
        root: tmpDir,
        generateTextFn: discover,
        generateObjectFn: fakeEmit(),
        resolveModel: stubResolveModel,
        onWarn: () => {},
      }),
    ).rejects.toThrow(new RegExp(SNAG_API_KEY_ENV));
    expect(discover).not.toHaveBeenCalled();
  });

  it("surfaces a clear GenerateError when the discovery gather seam throws", async () => {
    const discover: GenerateTextFn = vi.fn(async () => {
      throw new Error("boom");
    });
    const emit = fakeEmit();
    await expect(
      generateFromCapability("auth", {
        apiKey: "test-key",
        root: tmpDir,
        generateTextFn: discover,
        generateObjectFn: emit,
        resolveModel: stubResolveModel,
        onWarn: () => {},
      }),
    ).rejects.toBeInstanceOf(GenerateError);
    expect(emit).not.toHaveBeenCalled();
  });
});
