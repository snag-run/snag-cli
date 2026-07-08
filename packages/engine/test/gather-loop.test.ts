import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  generateFromCode,
  clampGatherStepCap,
  GATHER_STEP_CAP,
  MIN_GATHER_STEP_CAP,
  MAX_GATHER_STEP_CAP,
  EXPLORE_SCOPED_PROMPT_VERSION,
  EXPLORE_SCOPED_SYSTEM_PROMPT,
  CODE_EMIT_PROMPT_VERSION,
  ANTHROPIC_API_KEY_ENV,
  OPENAI_API_KEY_ENV,
  SNAG_API_KEY_ENV,
  SNAG_API_URL_ENV,
  SNAG_MODEL_ENV,
  SNAG_ADAPTER_ENV,
  SNAG_PROVIDER_NAME_ENV,
  type GenerateObjectFn,
  type GenerateObjectLike,
  type GenerateTextFn,
  type GenerateTextLike,
} from "../src/index.js";
import type { LintWarning } from "@snag-run/core";

// The agentic gather loop (#83): phase-1 `generateText` + the five read-only
// tools explores the repo, then phase-2 `generateObject` emits the SAME
// validated map through the shared tail. This suite drives both seams with
// fakes (no live key, no real tool calls), focusing on the loop-termination
// (liveness) contract: natural stop vs. the hard step-ceiling degrade path.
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

/** A fake phase-1 gather seam that ran `steps` steps and produced `text`. The
 * cap-hit signal needs both: `steps.length >= cap` AND `finishReason ===
 * "tool-calls"` (the model still wanted to call tools when the ceiling
 * force-stopped it). A natural convergence ends with `"stop"` regardless of step
 * count. `finishReason` defaults to `"stop"` (natural); pass `"tool-calls"` to
 * simulate a forced ceiling stop. */
function fakeGather(
  stepCount: number,
  text = "gathered: runner returns 42",
  finishReason = "stop",
): GenerateTextFn {
  return vi.fn(
    async (): Promise<GenerateTextLike> => ({
      text,
      steps: Array.from({ length: stepCount }, () => ({})),
      finishReason,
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
  tmpDir = mkdtempSync(join(tmpdir(), "snag-gather-"));
  codePath = join(tmpDir, "runner.ts");
  writeFileSync(codePath, "export function runner() {\n  return 42;\n}\n", "utf8");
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

describe("gather loop — phase-1 gather → phase-2 emit", () => {
  it("runs the gather seam first, then feeds its summary into the emit seam", async () => {
    const gather = fakeGather(3, "SUMMARY: runner() returns the literal 42; no boundaries.");
    const emit = fakeEmit();
    const doc = await generateFromCode(codePath, {
      apiKey: "test-key",
      generateTextFn: gather,
      generateObjectFn: emit,
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });

    expect(gather).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledTimes(1);
    // the gather seam is handed the five tools + the explore system prompt
    const gatherArgs = (gather as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(Object.keys(gatherArgs.tools).sort()).toEqual(
      ["git_diff", "git_log", "glob", "grep", "read"].sort(),
    );
    expect(gatherArgs.system).toMatch(/read-only tools/i);
    // module gather is scope-confined (#276): the supplied file IS the subject,
    // not a launch point for repo-wide exploration.
    expect(gatherArgs.system).toBe(EXPLORE_SCOPED_SYSTEM_PROMPT);
    expect(gatherArgs.system).toMatch(/supplied file IS the subject/);
    expect(gatherArgs.stopWhen).toBeDefined();
    // the emit seam receives the agent's gathered summary, not raw file bytes
    const emitArgs = (emit as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(emitArgs.prompt).toContain("SUMMARY: runner()");
    expect(emitArgs.system).toMatch(/FMEA/);

    expect(doc.schema).toBe("failure-map/v1");
    expect(doc.nodes.length).toBe(fixture.nodes.length);
  });

  it("stamps both the explore and emit prompt versions in meta.promptVersion", async () => {
    const doc = await generateFromCode(codePath, {
      apiKey: "test-key",
      generateTextFn: fakeGather(2),
      generateObjectFn: fakeEmit(),
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });
    expect(doc.meta.promptVersion).toContain(EXPLORE_SCOPED_PROMPT_VERSION);
    expect(doc.meta.promptVersion).toContain(CODE_EMIT_PROMPT_VERSION);
  });

  it("a naturally-converged gather (below the cap) does NOT stamp the degrade flag and emits no gather warning", async () => {
    const warnings: LintWarning[] = [];
    const doc = await generateFromCode(codePath, {
      apiKey: "test-key",
      generateTextFn: fakeGather(GATHER_STEP_CAP - 1),
      generateObjectFn: fakeEmit(),
      resolveModel: stubResolveModel,
      onWarn: (w) => warnings.push(w),
    });
    expect(doc.meta.gatherStoppedAtCap).toBeUndefined();
    expect(warnings.find((w) => w.code === "gather-incomplete")).toBeUndefined();
  });

  it("a gather that converges naturally EXACTLY at the cap (finishReason 'stop') is NOT flagged as incomplete", async () => {
    const warnings: LintWarning[] = [];
    const doc = await generateFromCode(codePath, {
      apiKey: "test-key",
      // landed on the ceiling step but the model chose to stop (natural
      // convergence), so this is complete — not a forced cap hit.
      generateTextFn: fakeGather(GATHER_STEP_CAP, undefined, "stop"),
      generateObjectFn: fakeEmit(),
      resolveModel: stubResolveModel,
      onWarn: (w) => warnings.push(w),
    });
    expect(doc.meta.gatherStoppedAtCap).toBeUndefined();
    expect(warnings.find((w) => w.code === "gather-incomplete")).toBeUndefined();
  });
});

describe("gather loop — liveness / loop termination", () => {
  it("bounds a non-converging loop: at the step ceiling it still emits a map, stamps the degrade flag, and emits a soft warning (no throw)", async () => {
    const warnings: LintWarning[] = [];
    const emit = fakeEmit();
    const doc = await generateFromCode(codePath, {
      apiKey: "test-key",
      // ceiling hit: the loop ran exactly GATHER_STEP_CAP steps (tool ping-pong)
      // and the model STILL wanted to call tools (finishReason "tool-calls").
      generateTextFn: fakeGather(GATHER_STEP_CAP, undefined, "tool-calls"),
      generateObjectFn: emit,
      resolveModel: stubResolveModel,
      onWarn: (w) => warnings.push(w),
    });

    // map STILL produced from whatever context was gathered
    expect(doc.schema).toBe("failure-map/v1");
    expect(emit).toHaveBeenCalledTimes(1);
    // meta stamped with the degrade flag
    expect(doc.meta.gatherStoppedAtCap).toBe(true);
    // a soft warning was emitted, not a throw
    const warn = warnings.find((w) => w.code === "gather-incomplete");
    expect(warn).toBeDefined();
    expect(warn!.message).toMatch(/context may be incomplete|step/i);
  });

  it("passes a step-count stop condition into the gather seam so the loop cannot run forever", async () => {
    const gather = fakeGather(2);
    await generateFromCode(codePath, {
      apiKey: "test-key",
      generateTextFn: gather,
      generateObjectFn: fakeEmit(),
      resolveModel: stubResolveModel,
      onWarn: () => {},
    });
    const args = (gather as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    // a deterministic, bounded stop condition is always supplied
    expect(args.stopWhen).toBeDefined();
    expect(GATHER_STEP_CAP).toBeGreaterThan(0);
    expect(Number.isFinite(GATHER_STEP_CAP)).toBe(true);
  });
});

describe("clampGatherStepCap — the --max-steps clamp (#129)", () => {
  it("falls back to the default cap when undefined", () => {
    expect(clampGatherStepCap(undefined)).toBe(GATHER_STEP_CAP);
  });

  it("passes a value already in range through (truncating to an integer)", () => {
    expect(clampGatherStepCap(40)).toBe(40);
    expect(clampGatherStepCap(40.9)).toBe(40);
  });

  it("clamps below the floor up and above the ceiling down", () => {
    expect(clampGatherStepCap(0)).toBe(MIN_GATHER_STEP_CAP);
    expect(clampGatherStepCap(-5)).toBe(MIN_GATHER_STEP_CAP);
    expect(clampGatherStepCap(1000)).toBe(MAX_GATHER_STEP_CAP);
  });

  it("falls back to the default for a non-finite value", () => {
    expect(clampGatherStepCap(Number.NaN)).toBe(GATHER_STEP_CAP);
    expect(clampGatherStepCap(Number.POSITIVE_INFINITY)).toBe(GATHER_STEP_CAP);
  });
});

describe("gather loop — maxSteps overrides the gather cap (#129)", () => {
  it("does NOT flag a run at the default cap when maxSteps raises the ceiling", async () => {
    const warnings: LintWarning[] = [];
    const doc = await generateFromCode(codePath, {
      apiKey: "test-key",
      // ran GATHER_STEP_CAP steps still wanting tools — but the ceiling is raised.
      generateTextFn: fakeGather(GATHER_STEP_CAP, undefined, "tool-calls"),
      generateObjectFn: fakeEmit(),
      resolveModel: stubResolveModel,
      maxSteps: GATHER_STEP_CAP + 10,
      onWarn: (w) => warnings.push(w),
    });
    expect(doc.meta.gatherStoppedAtCap).toBeUndefined();
    expect(warnings.find((w) => w.code === "gather-incomplete")).toBeUndefined();
  });

  it("flags a run that hits a LOWERED ceiling (maxSteps below the default)", async () => {
    const warnings: LintWarning[] = [];
    const doc = await generateFromCode(codePath, {
      apiKey: "test-key",
      // only 3 steps, but the ceiling was lowered to 3 and the model still wanted tools.
      generateTextFn: fakeGather(3, undefined, "tool-calls"),
      generateObjectFn: fakeEmit(),
      resolveModel: stubResolveModel,
      maxSteps: 3,
      onWarn: (w) => warnings.push(w),
    });
    expect(doc.meta.gatherStoppedAtCap).toBe(true);
    const warn = warnings.find((w) => w.code === "gather-incomplete");
    expect(warn).toBeDefined();
    // the warning names the (lowered) effective cap, not the constant default.
    expect(warn!.message).toContain("(3 steps)");
  });
});

describe("gather loop — review of recently-touched code can pull git tools", () => {
  it("the gather agent is handed git_diff/git_log and produces a map; ceiling-degrade path is exercised", async () => {
    const warnings: LintWarning[] = [];
    // simulate a non-converging review where the agent kept calling git tools
    const gather = fakeGather(GATHER_STEP_CAP, "diff context gathered", "tool-calls");
    const doc = await generateFromCode(codePath, {
      apiKey: "test-key",
      generateTextFn: gather,
      generateObjectFn: fakeEmit(),
      resolveModel: stubResolveModel,
      onWarn: (w) => warnings.push(w),
    });
    const args = (gather as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(args.tools).toHaveProperty("git_diff");
    expect(args.tools).toHaveProperty("git_log");
    expect(doc.schema).toBe("failure-map/v1");
    expect(doc.meta.gatherStoppedAtCap).toBe(true);
    expect(warnings.some((w) => w.code === "gather-incomplete")).toBe(true);
  });
});
