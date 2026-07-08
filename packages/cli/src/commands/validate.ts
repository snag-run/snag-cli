import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  failureMapSchema,
  lintGeneration,
  type FailureMap,
} from "@snag-run/core";

// `snag map validate <file>` — check that a Snag Map JSON file conforms to the
// `failure-map/v1` schema, and surface the soft-lint warnings the generate path
// would emit. Read-only: it never writes, never calls the engine's LLM gather,
// and so never spends a token. The exit code is the contract — 0 when the file
// is a valid map, 1 on any read/parse/schema failure — so it doubles as a CI
// gate and a pre-commit check for committed maps.
//
// This is the EMIT-tail validation surface lifted out as a standalone command:
// the same `failureMapSchema` + `lintGeneration` the generate path runs, exposed
// so a *different* front-end (e.g. a Claude Code skill that produces a map via
// CC's own harness) can check its output against the canonical schema without
// reimplementing validation.
//
// The filesystem read is the only seam: `runValidate` takes an injectable
// `readFile` so its behavior (error messages, exit codes, lint surfacing) is
// unit-tested without touching the real disk.

/** The file-read seam — returns the file's text, or rejects (default: fs). */
export type ReadFileFn = (absPath: string) => Promise<string>;

export interface RunValidateDeps {
  /** Working directory the file path is resolved against (default: process.cwd()). */
  cwd?: string;
  /** Injectable file read (default: `fs/promises` readFile, utf8). */
  readFile?: ReadFileFn;
  /** Stdout sink (default: console.log). */
  log?: (message: string) => void;
  /** Stderr sink (default: console.error). */
  error?: (message: string) => void;
}

/**
 * Run the `map validate` subcommand. Returns a process exit code (0 valid, 1
 * invalid/unreadable). Validation is two-tier, mirroring the generate path:
 *   1. HARD — `failureMapSchema` parse (shape + node-id uniqueness + edge
 *      referential integrity). A failure is fatal: report each issue, exit 1.
 *   2. SOFT — `lintGeneration` over the validated doc (orphan failures,
 *      unreachable nodes, degenerate duplicates, …). Warnings are surfaced on
 *      STDERR but never change the exit code — a clean schema is still "valid".
 */
export async function runValidate(
  file: string | undefined,
  deps: RunValidateDeps = {},
): Promise<number> {
  const log = deps.log ?? ((m: string) => console.log(m));
  const error = deps.error ?? ((m: string) => console.error(m));

  if (!file || file.trim() === "") {
    error("usage: snag map validate <file>");
    error("  <file>  path to a Snag Map JSON file to validate");
    return 1;
  }

  const cwd = deps.cwd ?? process.cwd();
  const read = deps.readFile ?? ((p: string) => readFile(p, "utf8"));

  let raw: string;
  try {
    raw = await read(resolve(cwd, file));
  } catch (cause) {
    error(`Could not read ${file}: ${messageOf(cause)}`);
    return 1;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    error(`Could not parse ${file} as JSON: ${messageOf(cause)}`);
    return 1;
  }

  // HARD validation: schema shape + the superRefine invariants (unique node ids,
  // every edge endpoint resolves to a node). safeParse keeps control here so each
  // issue is reported with its path rather than throwing an opaque error.
  const result = failureMapSchema.safeParse(parsed);
  if (!result.success) {
    error(`Invalid Snag Map: ${file}`);
    for (const issue of result.error.issues) {
      const at = issue.path.length > 0 ? issue.path.join(".") : "(root)";
      error(`  - ${at}: ${issue.message}`);
    }
    return 1;
  }

  // SOFT lint over the validated document. `lintGeneration` reads only
  // `{ nodes, edges }`, which the full document carries at top level, so a
  // FailureMap lints directly. Warnings never fail the command.
  const doc: FailureMap = result.data;
  const warnings = lintGeneration(doc);
  for (const w of warnings) {
    const at = w.nodeId ? ` [${w.nodeId}]` : "";
    error(`Warning${at} (${w.code}): ${w.message}`);
  }

  const summary =
    `Valid Snag Map: ${file} ` +
    `(${doc.nodes.length} nodes, ${doc.edges.length} edges` +
    (warnings.length > 0 ? `, ${warnings.length} warning(s)` : "") +
    ")";
  log(summary);
  return 0;
}

/** Extract a human-readable message from a thrown value (Error or otherwise). */
function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
