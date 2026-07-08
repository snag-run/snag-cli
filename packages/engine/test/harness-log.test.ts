import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NoObjectGeneratedError } from "ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  generateFromCode,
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
  type GenerateObjectFn,
  type GenerateObjectLike,
  type GenerateTextFn,
  type GenerateTextLike,
} from "../src/index.js";
import { summarizeToolArgs, type HarnessLogEvent } from "@snag-run/core";

// Harness logging seam (#45): the engine emits structured `HarnessLogEvent`s
// through the optional `onLog` sink during a run. The engine stays SILENT with
// no sink; with a sink it emits an ordered resolved → gather-start → step* →
// gather-done → emit-start → emit-done sequence (`resolved` comes first, from
// resolveConfig before any LLM call, so it survives a failed run — #120). The
// CLI does all filtering/formatting.

const goldenGeneration = {
  nodes: [
    { id: "a", type: "step", label: "A" },
    { id: "b", type: "terminal", label: "Done" },
  ],
  edges: [{ from: "a", to: "b", type: "happy" }],
};

const stubResolveModel = () => ({}) as never;

function fakeEmit(): GenerateObjectFn {
  return vi.fn(
    async (): Promise<GenerateObjectLike> => ({
      object: goldenGeneration,
      usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
    }),
  );
}

/**
 * A fake gather seam that, when handed an `onStepFinish` callback, replays a
 * couple of synthetic steps through it (mirroring how the real AI SDK invokes
 * `onStepFinish` per step), then returns the gathered result.
 */
function fakeGatherWithSteps(
  stepCount: number,
  finishReason = "stop",
): GenerateTextFn {
  return vi.fn(async (args): Promise<GenerateTextLike> => {
    const onStepFinish = (args as { onStepFinish?: (s: unknown) => void })
      .onStepFinish;
    if (onStepFinish) {
      onStepFinish({
        toolCalls: [{ toolName: "read", input: { path: "src/a.ts" } }],
      });
      onStepFinish({
        toolCalls: [{ toolName: "grep", input: { pattern: "stopWhen" } }],
      });
    }
    return {
      text: "gathered",
      steps: Array.from({ length: stepCount }, () => ({})),
      finishReason,
      files: ["src/a.ts"],
      // Gather call usage (#292) — folded into the per-run aggregate.
      usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
    };
  });
}

/** A fake emit seam that always rejects with the given error (#279 failure path). */
function rejectingEmit(error: unknown): GenerateObjectFn {
  return vi.fn(async () => {
    throw error;
  });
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
  tmpDir = mkdtempSync(join(tmpdir(), "snag-hlog-"));
  codePath = join(tmpDir, "runner.ts");
  writeFileSync(codePath, "export const x = 1;\n", "utf8");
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

describe("engine onLog seam — generateFromCode", () => {
  it("emits an ordered gather-start → step* → gather-done → emit-start → emit-done sequence", async () => {
    const events: HarnessLogEvent[] = [];
    await generateFromCode(codePath, {
      apiKey: "k",
      generateTextFn: fakeGatherWithSteps(3),
      generateObjectFn: fakeEmit(),
      resolveModel: stubResolveModel,
      onWarn: () => {},
      onLog: (e) => events.push(e),
    });

    const phases = events.map((e) => e.phase);
    // `resolved` is emitted first (from resolveConfig, before any LLM call) so it
    // survives a failed run (#120), then the gather→emit sequence.
    expect(phases[0]).toBe("resolved");
    expect(phases[1]).toBe("gather-start");
    // `emit-done` is the final event; `emit-start` precedes it (the usage events
    // for the emit + run aggregate land between them — #292).
    expect(phases.at(-1)).toBe("emit-done");
    expect(phases.indexOf("emit-start")).toBeGreaterThan(
      phases.indexOf("gather-done"),
    );
    expect(phases.indexOf("emit-start")).toBeLessThan(
      phases.lastIndexOf("emit-done"),
    );
    expect(phases).toContain("gather-done");

    // the resolved event carries the resolved adapter + model ids
    const resolved = events.find((e) => e.phase === "resolved")!;
    expect(resolved.adapter).toBe("anthropic");
    expect(resolved.model).toBe("claude-sonnet-4-6");

    // step events carry tool + a concise args summary
    const steps = events.filter((e) => e.phase === "step");
    expect(steps).toHaveLength(2);
    expect(steps[0]).toMatchObject({ step: 1, tool: "read", args: "src/a.ts" });
    expect(steps[1]).toMatchObject({ tool: "grep" });
    expect(steps[1]!.args).toContain("stopWhen");

    // gather-done carries the step count + discovered files + finishReason
    const done = events.find((e) => e.phase === "gather-done")!;
    expect(done.step).toBe(3);
    expect(done.files).toEqual(["src/a.ts"]);
    expect(done.finishReason).toBe("stop");
    expect(done.stoppedAtCap).toBe(false);
  });

  it("stamps stoppedAtCap on gather-done when the loop hit its ceiling", async () => {
    const events: HarnessLogEvent[] = [];
    await generateFromCode(codePath, {
      apiKey: "k",
      generateTextFn: fakeGatherWithSteps(GATHER_STEP_CAP, "tool-calls"),
      generateObjectFn: fakeEmit(),
      resolveModel: stubResolveModel,
      onWarn: () => {},
      onLog: (e) => events.push(e),
    });
    const done = events.find((e) => e.phase === "gather-done")!;
    expect(done.stoppedAtCap).toBe(true);
  });

  it("stays silent (no throw, no emission) when no onLog sink is passed", async () => {
    await expect(
      generateFromCode(codePath, {
        apiKey: "k",
        generateTextFn: fakeGatherWithSteps(2),
        generateObjectFn: fakeEmit(),
        resolveModel: stubResolveModel,
        onWarn: () => {},
      }),
    ).resolves.toBeDefined();
  });

  it("surfaces a ranged read (#278) in the step trace as path:start-end (end-to-end)", async () => {
    // Proves the FULL chain — a `read` tool call carrying offset/limit flows
    // through onStepFinish → step event → args summary as `path:start-end`. So a
    // gather trace with NO line numbers means the model read whole files, not
    // that ranged reads can't show up.
    const events: HarnessLogEvent[] = [];
    const gatherWithRangedRead: GenerateTextFn = vi.fn(
      async (args): Promise<GenerateTextLike> => {
        const onStepFinish = (args as { onStepFinish?: (s: unknown) => void })
          .onStepFinish;
        onStepFinish?.({
          toolCalls: [
            { toolName: "read", input: { path: "worktree.go", offset: 200, limit: 100 } },
          ],
        });
        return {
          text: "gathered",
          steps: [{}],
          finishReason: "stop",
          files: ["worktree.go"],
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        };
      },
    );
    await generateFromCode(codePath, {
      apiKey: "k",
      generateTextFn: gatherWithRangedRead,
      generateObjectFn: fakeEmit(),
      resolveModel: stubResolveModel,
      onWarn: () => {},
      onLog: (e) => events.push(e),
    });
    const step = events.find((e) => e.phase === "step" && e.tool === "read");
    expect(step?.args).toBe("worktree.go:200-299");
  });
});

describe("engine onLog seam — generateFromCapability", () => {
  it("emits the same ordered phase sequence on the discovery path", async () => {
    const events: HarnessLogEvent[] = [];
    await generateFromCapability("checkout", {
      apiKey: "k",
      root: tmpDir,
      generateTextFn: fakeGatherWithSteps(2),
      generateObjectFn: fakeEmit(),
      resolveModel: stubResolveModel,
      onWarn: () => {},
      onLog: (e) => events.push(e),
    });
    const phases = events.map((e) => e.phase);
    expect(phases[0]).toBe("resolved");
    expect(phases[1]).toBe("gather-start");
    expect(phases).toContain("gather-done");
    expect(phases.at(-1)).toBe("emit-done");
  });
});

describe("summarizeToolArgs", () => {
  it("picks the salient field per tool", () => {
    expect(summarizeToolArgs("read", { path: "a/b.ts" })).toBe("a/b.ts");
    expect(summarizeToolArgs("grep", { pattern: "foo" })).toBe('"foo"');
    expect(summarizeToolArgs("glob", { pattern: "**/*.ts" })).toBe("**/*.ts");
    expect(summarizeToolArgs("git_log", { ref: "HEAD~3" })).toBe("HEAD~3");
  });

  it("renders a ranged read (#278) as path:start-end", () => {
    // offset + limit → an inclusive span (start .. start+limit-1).
    expect(summarizeToolArgs("read", { path: "worktree.go", offset: 200, limit: 100 })).toBe(
      "worktree.go:200-299",
    );
    // limit only → from line 1.
    expect(summarizeToolArgs("read", { path: "a.ts", limit: 40 })).toBe("a.ts:1-40");
    // offset only (open to EOF) → start+.
    expect(summarizeToolArgs("read", { path: "a.ts", offset: 500 })).toBe("a.ts:500+");
    // no range → bare path (whole-file read), unchanged.
    expect(summarizeToolArgs("read", { path: "a.ts" })).toBe("a.ts");
  });

  it("degrades to undefined for odd input, never throwing", () => {
    expect(summarizeToolArgs("read", null)).toBeUndefined();
    expect(summarizeToolArgs("read", "nope")).toBeUndefined();
    expect(summarizeToolArgs("read", {})).toBeUndefined();
  });
});

describe("token-usage logging — agentic fan-out (#292)", () => {
  it("emits a gather usage, an emit usage, and a run aggregate summing both", async () => {
    const events: HarnessLogEvent[] = [];
    await generateFromCode(codePath, {
      apiKey: "k",
      generateTextFn: fakeGatherWithSteps(3),
      generateObjectFn: fakeEmit(),
      resolveModel: stubResolveModel,
      onWarn: () => {},
      onLog: (e) => events.push(e),
    });

    const usage = events.filter((e) => e.phase === "usage");
    // The agentic path fans out into a gather + an emit call, then a run
    // aggregate — in that order.
    expect(usage.map((e) => e.call)).toEqual(["gather", "emit", "run"]);
    // gather usage (from the fake gather seam)
    expect(usage.find((e) => e.call === "gather")!.tokenUsage).toEqual({
      input: 100,
      output: 50,
      total: 150,
    });
    // emit usage (from the fake emit seam)
    expect(usage.find((e) => e.call === "emit")!.tokenUsage).toEqual({
      input: 10,
      output: 10,
      total: 20,
    });
    // run aggregate = gather + emit
    expect(usage.find((e) => e.call === "run")!.tokenUsage).toEqual({
      input: 110,
      output: 60,
      total: 170,
    });
  });
});

describe("emit-failure diagnostic — agentic fan-out (#279)", () => {
  it("emits the gather summary + rejected object before throwing", async () => {
    const rejected = '{ "nodes": [ { "id": "bad" } ] }';
    const error = new NoObjectGeneratedError({
      message: "No object generated.",
      text: rejected,
      finishReason: "stop",
      response: undefined as never,
      usage: undefined as never,
    });

    const events: HarnessLogEvent[] = [];
    await expect(
      generateFromCode(codePath, {
        apiKey: "k",
        generateTextFn: fakeGatherWithSteps(3),
        generateObjectFn: rejectingEmit(error),
        resolveModel: stubResolveModel,
        onWarn: () => {},
        onLog: (e) => events.push(e),
      }),
    ).rejects.toBeInstanceOf(GenerateError);

    const failure = events.find((e) => e.phase === "emit-failure");
    expect(failure).toBeDefined();
    // The gather summary that fed the failed emit (the agent's hand-off text).
    expect(failure!.gatherSummary).toBe("gathered");
    // The rejected/partial object the model produced.
    expect(failure!.rejectedObject).toBe(rejected);
  });
});
