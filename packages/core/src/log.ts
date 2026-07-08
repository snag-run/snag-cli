// Harness logging seam (#45) — a small, structured, side-channel event type the
// engine emits during a generation run, and the no-op default sink.
//
// The engine library stays SILENT unless a caller passes `onLog`: the CLI is the
// sink and does all level filtering + formatting (per the `engine` component
// level). Logging is purely additive — it never touches map output, the schema,
// or `meta`. All formatting/channel decisions (stderr, prefixes) live in the CLI.

/**
 * One structured harness-log event emitted during a generation run. `phase`
 * discriminates the event; the remaining fields are phase-specific and optional
 * so the type stays small and forward-compatible. The engine emits these; the
 * CLI decides what (if anything) to render based on the resolved `engine` level.
 *
 *   - `resolved`      — config resolution settled (opts > SNAG_* env > default),
 *                       emitted BEFORE any LLM call so it survives a failed run;
 *                       carries the resolved `adapter` + `model` ids (#120).
 *   - `gather-start`  — phase-1 gather loop is about to run.
 *   - `step`          — one agent step finished (a tool call); carries `step`
 *                       (1-based index), `tool` (name), and a concise `args`
 *                       string (e.g. the read path / grep pattern).
 *   - `gather-done`   — phase-1 finished; carries the total `step` count, the
 *                       discovered `files`, `finishReason`, and `stoppedAtCap`.
 *   - `emit-start`    — phase-2 structured emit is about to run.
 *   - `emit-done`     — phase-2 finished.
 *   - `usage`         — token usage for one LLM call, or the per-run aggregate
 *                       (#292). Carries `call` (which LLM call the counts are
 *                       for: `"gather"` | `"emit"` | `"run"` for the aggregate)
 *                       and `tokenUsage` (input/output/total). A run that fans
 *                       out into a gather + an emit emits one `usage` per call
 *                       plus a final `call: "run"` aggregate.
 *   - `emit-failure`  — the phase-2 emit failed schema validation (#279). A
 *                       verbose-tier diagnostic dump carrying the `gatherSummary`
 *                       (the only context the emit had, on the agentic paths) and
 *                       the `rejectedObject` (the malformed text the model
 *                       produced), so a failed run is diagnosable without a paid
 *                       re-run. Emitted just before the engine throws; the CLI
 *                       gates it to the verbose `engine` level.
 */
export interface HarnessLogEvent {
  phase:
    | "resolved"
    | "gather-start"
    | "step"
    | "gather-done"
    | "emit-start"
    | "emit-done"
    | "usage"
    | "emit-failure";
  /** Resolved adapter id for a `resolved` event (matches `meta.adapter`). */
  adapter?: string;
  /** Resolved model id for a `resolved` event (matches `meta.model`). */
  model?: string;
  /** 1-based step index for a `step` event; total step count for `gather-done`. */
  step?: number;
  /** Tool name for a `step` event (e.g. `"read"`, `"grep"`). */
  tool?: string;
  /** Concise tool-call argument summary for a `step` event (e.g. a path/pattern). */
  args?: string;
  /** Discovered file set for a `gather-done` event (the files read into context). */
  files?: readonly string[];
  /** AI SDK final finish reason for a `gather-done` event. */
  finishReason?: string;
  /** Whether the gather loop hit its hard step ceiling (`gather-done`). */
  stoppedAtCap?: boolean;
  /** Which LLM call a `usage` event reports: the phase-1 `"gather"` call, the
   * phase-2 `"emit"` call, or `"run"` for the per-run aggregate (#292). */
  call?: "gather" | "emit" | "run";
  /** Token usage for a `usage` event (input/output/total). All non-negative
   * integers; absent provider counts are coerced to 0 (#292). */
  tokenUsage?: { input: number; output: number; total: number };
  /** The gather summary that fed the failed emit (`emit-failure`, #279) — the
   * only context the model had on the agentic paths. Absent on the doc path
   * (no gather) and when no gather text was captured. */
  gatherSummary?: string;
  /** The rejected/partial object the model produced (`emit-failure`, #279) — the
   * raw malformed text the AI SDK exposes on `NoObjectGeneratedError`, so the
   * failure can be read directly. Absent when the SDK exposed no text. */
  rejectedObject?: string;
}

/** The harness-log sink the engine calls. Default is a no-op (library stays silent). */
export type OnLogFn = (event: HarnessLogEvent) => void;

/** The no-op default sink — the engine emits nothing unless the caller wires one. */
export const noopOnLog: OnLogFn = () => {};

/**
 * Build a concise, single-line argument summary for a step event from a tool
 * call's input object. Defensive against the SDK step shape — an odd/missing
 * input degrades to `undefined`, never a throw. Picks the most salient field per
 * tool (path for read/glob, pattern for grep, ref for git) and falls back to a
 * compact JSON of the input.
 */
export function summarizeToolArgs(
  tool: string | undefined,
  input: unknown,
): string | undefined {
  if (input === null || typeof input !== "object") return undefined;
  const obj = input as Record<string, unknown>;
  const pick = (key: string): string | undefined => {
    const v = obj[key];
    return typeof v === "string" && v !== "" ? v : undefined;
  };
  switch (tool) {
    case "read": {
      const path = pick("path");
      if (path === undefined) return undefined;
      // Surface a ranged read (#278) as `path:start-end` (whole-file reads stay
      // bare `path`), so a verbose gather trace shows exactly which spans the
      // agent paged — e.g. `worktree.go:200-299`.
      const offset = typeof obj.offset === "number" ? obj.offset : undefined;
      const limit = typeof obj.limit === "number" ? obj.limit : undefined;
      if (offset === undefined && limit === undefined) return path;
      const start = offset !== undefined ? offset : 1;
      return limit !== undefined ? `${path}:${start}-${start + limit - 1}` : `${path}:${start}+`;
    }
    case "glob":
      return pick("pattern") ?? pick("glob");
    case "grep": {
      const p = pick("pattern");
      return p === undefined ? undefined : `"${p}"`;
    }
    case "git_diff":
    case "git_log":
      return pick("ref") ?? pick("path");
    default:
      break;
  }
  // Fallback: a compact one-line JSON of the input, trimmed for log readability.
  try {
    const json = JSON.stringify(obj);
    if (!json || json === "{}") return undefined;
    return json.length > 120 ? `${json.slice(0, 117)}...` : json;
  } catch {
    return undefined;
  }
}
