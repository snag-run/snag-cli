// Component-split harness logging (#45) — the CLI side of the seam.
//
// Two independent components, each at one of three levels:
//   - `cli`    (orchestration)  default NORMAL
//   - `engine` (agent harness)  default QUIET (errors only)
//
// Controls, precedence HIGH→LOW: per-component flag > global flag > SNAG_LOG env
// > defaults. Global `-v`/`--verbose` set both verbose; `-q`/`--quiet` set both
// quiet. Per-component `--log <comp>=<level>` (comma-list / repeatable). Env
// `SNAG_LOG=debug` (all) or `SNAG_LOG=cli:debug,engine:error` (per-component).
// Aliases: quiet=error, normal=info, verbose=debug.
//
// ALL harness logging goes to STDERR; stdout stays clean (the `Wrote Snag Map`
// result line is unaffected). This module is pure config + a sink factory; the
// commands inject the resulting `Logger` and call its level-gated methods.

import type { HarnessLogEvent } from "@snag-run/core";

/** The canonical three verbosity levels a component can be at. */
export type LogLevel = "quiet" | "normal" | "verbose";
/** The two independent logging components. */
export type LogComponent = "cli" | "engine";

/** Numeric rank for level comparison (higher = more verbose). */
const RANK: Record<LogLevel, number> = { quiet: 0, normal: 1, verbose: 2 };

/** Accepted level tokens (canonical + aliases) → canonical level. */
const LEVEL_ALIASES: Record<string, LogLevel> = {
  quiet: "quiet",
  error: "quiet",
  normal: "normal",
  info: "normal",
  verbose: "verbose",
  debug: "verbose",
};

const COMPONENTS: readonly LogComponent[] = ["cli", "engine"];

/** The default level per component when nothing overrides it. */
const DEFAULTS: Record<LogComponent, LogLevel> = {
  cli: "normal",
  engine: "quiet",
};

/** The resolved per-component levels for a run. */
export interface ResolvedLevels {
  cli: LogLevel;
  engine: LogLevel;
}

/** Parsed logging flags off the `snag map` arg list. */
export interface LogFlags {
  /** Global level from `-v`/`--verbose` / `-q`/`--quiet` (applies to both). */
  global?: LogLevel;
  /** Per-component levels from `--log` (canonical or alias tokens accepted). */
  components?: Partial<Record<LogComponent, string>>;
}

/** Is `value` a recognised level token (canonical or alias)? */
function toLevel(value: string): LogLevel | undefined {
  return LEVEL_ALIASES[value.trim().toLowerCase()];
}

/**
 * Parse `-v`/`--verbose`, `-q`/`--quiet`, and `--log <comp>=<level>` (comma-list
 * and/or repeated; `=` or spaced form) out of the raw args, returning the
 * positional remainder untouched (the subcommand + path are left for the
 * `snag map` dispatcher). A malformed `--log` value is a clear user error —
 * mirroring how `parseViewArgs` rejects bad flag values.
 */
export function parseLogFlags(args: readonly string[]): {
  flags: LogFlags;
  rest: string[];
  error?: string;
} {
  const flags: LogFlags = {};
  const rest: string[] = [];
  const arr = [...args];

  const applyLogValue = (value: string): string | undefined => {
    // `--log` accepts a comma-separated list of `<comp>=<level>` pairs.
    let sawPair = false;
    for (const pair of value.split(",")) {
      const trimmed = pair.trim();
      if (trimmed === "") continue;
      sawPair = true;
      const eq = trimmed.indexOf("=");
      if (eq === -1) {
        return `Invalid --log value "${trimmed}" (expected <component>=<level>)`;
      }
      const comp = trimmed.slice(0, eq).trim().toLowerCase();
      const lvl = trimmed.slice(eq + 1).trim().toLowerCase();
      if (!COMPONENTS.includes(comp as LogComponent)) {
        return `Unknown --log component "${comp}" (expected one of ${COMPONENTS.join(", ")})`;
      }
      if (toLevel(lvl) === undefined) {
        return `Unknown --log level "${lvl}" (expected quiet|normal|verbose or error|info|debug)`;
      }
      flags.components = { ...flags.components, [comp]: lvl };
    }
    if (!sawPair) {
      return `Invalid --log value "${value}" (expected <component>=<level>)`;
    }
    return undefined;
  };

  for (let i = 0; i < arr.length; i++) {
    const arg = arr[i];
    if (arg === undefined) continue;

    if (arg === "-v" || arg === "--verbose") {
      flags.global = "verbose";
      continue;
    }
    if (arg === "-q" || arg === "--quiet") {
      flags.global = "quiet";
      continue;
    }
    if (arg === "--log") {
      const value = arr[++i];
      if (value === undefined || value === "") {
        return {
          flags,
          rest,
          error: "Missing value for --log (expected --log <component>=<level>)",
        };
      }
      const err = applyLogValue(value);
      if (err) return { flags, rest, error: err };
      continue;
    }
    if (arg.startsWith("--log=")) {
      const value = arg.slice("--log=".length);
      if (value === "") {
        return {
          flags,
          rest,
          error: "Missing value for --log (expected --log=<component>=<level>)",
        };
      }
      const err = applyLogValue(value);
      if (err) return { flags, rest, error: err };
      continue;
    }

    rest.push(arg);
  }

  return { flags, rest };
}

/**
 * Parse a `SNAG_LOG` env value into per-component levels. Accepts `debug`
 * (a bare level → applies to all components) or a comma-list of `comp:level`
 * (or `comp=level`) pairs. Returns `{ components }` on success or `{ error }`
 * on a malformed token.
 */
function parseEnvLog(
  value: string,
): { components: Partial<Record<LogComponent, LogLevel>> } | { error: string } {
  const trimmed = value.trim();
  if (trimmed === "") return { components: {} };

  // A bare level (no separator) applies to every component.
  if (!trimmed.includes(":") && !trimmed.includes("=") && !trimmed.includes(",")) {
    const lvl = toLevel(trimmed);
    if (lvl === undefined) return { error: `Invalid SNAG_LOG level "${trimmed}"` };
    return { components: { cli: lvl, engine: lvl } };
  }

  const components: Partial<Record<LogComponent, LogLevel>> = {};
  let sawPair = false;
  for (const pair of trimmed.split(",")) {
    const p = pair.trim();
    if (p === "") continue;
    sawPair = true;
    const sep = p.search(/[:=]/);
    if (sep === -1) {
      return { error: `Invalid SNAG_LOG entry "${p}" (expected <component>:<level>)` };
    }
    const comp = p.slice(0, sep).trim().toLowerCase();
    const lvl = toLevel(p.slice(sep + 1));
    if (!COMPONENTS.includes(comp as LogComponent)) {
      return { error: `Unknown SNAG_LOG component "${comp}"` };
    }
    if (lvl === undefined) {
      return { error: `Invalid SNAG_LOG level for "${comp}"` };
    }
    components[comp as LogComponent] = lvl;
  }
  if (!sawPair) return { error: `Invalid SNAG_LOG value "${value}"` };
  return { components };
}

/**
 * Resolve the effective per-component levels from parsed `flags` + `env`, with
 * precedence HIGH→LOW: per-component flag > global flag > SNAG_LOG env >
 * defaults. Pure. A malformed `SNAG_LOG` is normally ignored (lenient — a bad
 * env var shouldn't break a run); pass `{ strict: true }` to surface it as
 * `{ error }` instead (used at the CLI entry where it can fail the command).
 */
export function resolveLogLevels(
  flags: LogFlags,
  env: { SNAG_LOG?: string },
  opts: { strict?: boolean } = {},
): ResolvedLevels | { error: string } {
  // Layer 1 (lowest): defaults.
  const levels: ResolvedLevels = { ...DEFAULTS };

  // Layer 2: env SNAG_LOG.
  if (env.SNAG_LOG !== undefined && env.SNAG_LOG.trim() !== "") {
    const parsed = parseEnvLog(env.SNAG_LOG);
    if ("error" in parsed) {
      if (opts.strict) return { error: parsed.error };
      // lenient: ignore the bad env value entirely
    } else {
      if (parsed.components.cli) levels.cli = parsed.components.cli;
      if (parsed.components.engine) levels.engine = parsed.components.engine;
    }
  }

  // Layer 3: global flag (applies to both components).
  if (flags.global) {
    levels.cli = flags.global;
    levels.engine = flags.global;
  }

  // Layer 4 (highest): per-component flags.
  for (const comp of COMPONENTS) {
    const raw = flags.components?.[comp];
    if (raw !== undefined) {
      const lvl = toLevel(raw);
      if (lvl !== undefined) levels[comp] = lvl;
    }
  }

  return levels;
}

/**
 * The level-gated logging sink the commands use. All output is written to the
 * injected `error` sink (STDERR); stdout is reserved for the result line. Each
 * method is a no-op unless its component's resolved level is at/above the
 * method's threshold, so callers don't repeat level checks.
 */
export interface Logger {
  /** The resolved levels (exposed for tests / conditional formatting). */
  readonly levels: ResolvedLevels;
  /** cli ≥ normal: a one-line start banner before generation. */
  cliBanner(message: string): void;
  /** cli ≥ verbose: orchestration detail (resolved verb, adapter/model, handoff). */
  cliVerbose(message: string): void;
  /** Build the engine `onLog` sink honoring the resolved `engine` level. */
  engineSink(): (event: HarnessLogEvent) => void;
}

/**
 * Build a {@link Logger} from resolved levels + a STDERR sink. The harness-log
 * formatting (gather summary at `normal`, per-step trace + finishReason at
 * `verbose`) lives here so the engine stays format-free.
 */
export function makeLogger(
  levels: ResolvedLevels,
  stderr: (message: string) => void,
): Logger {
  const cliAtLeast = (l: LogLevel) => RANK[levels.cli] >= RANK[l];
  const engineAtLeast = (l: LogLevel) => RANK[levels.engine] >= RANK[l];

  return {
    levels,
    cliBanner(message: string) {
      if (cliAtLeast("normal")) stderr(message);
    },
    cliVerbose(message: string) {
      if (cliAtLeast("verbose")) stderr(message);
    },
    engineSink() {
      return (event: HarnessLogEvent) => {
        switch (event.phase) {
          case "resolved":
            // The resolved adapter/model is a cli-orchestration detail (what the
            // engine settled on), delivered over the engine onLog seam but gated
            // on the CLI verbose level — same threshold as the old pre-run line,
            // now sourced from the engine instead of the flags (#120). Emitted
            // before any LLM call, so it survives a failed run.
            if (cliAtLeast("verbose")) {
              stderr(`adapter=${event.adapter ?? "?"} model=${event.model ?? "?"}`);
            }
            break;
          case "gather-start":
            // No line at any level — the cli banner already signals the start.
            break;
          case "step":
            if (engineAtLeast("verbose")) {
              const detail = event.args ? ` ${event.args}` : "";
              stderr(`· step ${event.step}: ${event.tool ?? "?"}${detail}`);
            }
            break;
          case "gather-done":
            if (engineAtLeast("normal")) {
              const n = event.step ?? 0;
              const m = event.files?.length ?? 0;
              stderr(`gather: ${n} steps, ${m} files`);
            }
            if (engineAtLeast("verbose")) {
              stderr(
                `  finishReason=${event.finishReason ?? "?"}` +
                  (event.stoppedAtCap ? " gatherStoppedAtCap=true" : ""),
              );
            }
            break;
          case "emit-start":
            if (engineAtLeast("normal")) stderr("emit: starting…");
            break;
          case "emit-done":
            if (engineAtLeast("normal")) stderr("emit: done");
            break;
          case "usage": {
            // Token usage (#292): the per-run aggregate is the cost-signal
            // headline (engine ≥ normal); the per-call breakdown is a verbose
            // detail. `call` discriminates which call the counts are for.
            const u = event.tokenUsage;
            if (!u) break;
            const line =
              `tokens (${event.call ?? "?"}): ` +
              `${u.input} in + ${u.output} out = ${u.total} total`;
            if (event.call === "run") {
              if (engineAtLeast("normal")) stderr(line);
            } else if (engineAtLeast("verbose")) {
              stderr(`  ${line}`);
            }
            break;
          }
          case "emit-failure":
            // Verbose-tier failure diagnostic (#279): the gather summary that fed
            // the failed emit + the rejected/partial object the model produced, so
            // a failed run is diagnosable without a paid re-run. Verbose only; the
            // thrown error already carries the terse `path: message` summary.
            if (engineAtLeast("verbose")) {
              if (event.gatherSummary !== undefined) {
                stderr("emit failed — gather summary that fed the emit:");
                stderr(event.gatherSummary);
              }
              if (event.rejectedObject !== undefined) {
                stderr("emit failed — rejected object the model produced:");
                stderr(event.rejectedObject);
              }
            }
            break;
        }
      };
    },
  };
}
