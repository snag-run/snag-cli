import { readFileSync, readdirSync, type Dirent } from "node:fs";
import { join, relative } from "node:path";
import { z } from "zod";
import { tool, type Tool } from "ai";
import { confinePath, ToolGuardError } from "./root-confine.js";

// `grep` -- search file contents for a regex under a (root-confined) path,
// returning `relpath:line:match` lines. Implemented as an in-process directory
// walk + JS RegExp, NOT a shelled-out `grep`, to stay strictly on the
// no-execution floor (no untrusted command surface). Read-only.

export interface GrepArgs {
  pattern: string;
  /** Sub-path to search under, relative to the root. Defaults to the root. */
  path?: string;
  /** Max matching lines before truncation. */
  maxMatches?: number;
}

export interface GrepResult {
  text: string;
  matchCount: number;
  truncated: boolean;
}

export const DEFAULT_MAX_MATCHES = 200;

/**
 * BEST-EFFORT, intentionally NOT bulletproof: a conservative static pre-screen
 * that rejects the obvious catastrophic-backtracking shapes an LLM tends to
 * emit (nested/adjacent unbounded quantifiers — `(a+)+`, `(a*)*`, `(a+)*`, a
 * quantified group immediately followed by another unbounded quantifier).
 *
 * Why a static screen rather than a real bound? A JS `RegExp.exec` runs
 * synchronously and cannot be interrupted once entered, so the only way to
 * truly cap match time is a separate engine (`re2`) or a Worker with a
 * deadline — and the pinned approach for #128 is explicitly to add NO new
 * dependency and keep this tool synchronous. This screen catches the common
 * pathological forms cheaply; exotic blow-ups can still slip through, which is
 * acceptable because the only "attacker" is the model constructing its own
 * query (impact is bounded) and re2/Worker remain on the table if this proves
 * insufficient.
 *
 * Returns a readable reason string when the pattern looks dangerous, or
 * `undefined` when it passes the screen.
 */
export function screenPattern(pattern: string): string | undefined {
  // A group `(...)` (or single-token class/char) carrying an unbounded
  // quantifier (`*`, `+`, or `{n,}`), immediately re-quantified by another
  // unbounded quantifier — the classic `(a+)+` / `(a*)*` / `(.*){1,}` blow-up.
  // We look for a quantified, parenthesised group followed by a top-level
  // unbounded quantifier.
  const nestedQuantifiedGroup =
    /\([^()]*[*+]\)[*+]|\([^()]*[*+]\)\{\d*,\}|\([^()]*\{\d+,\}\)[*+]/;
  if (nestedQuantifiedGroup.test(pattern)) {
    return (
      "Invalid pattern: rejected as a potential catastrophic-backtracking " +
      "(ReDoS) shape — nested or re-quantified unbounded group " +
      `(e.g. (a+)+). Rewrite without the nested quantifier. Pattern: ${pattern}`
    );
  }
  return undefined;
}

/** Directory names skipped during the walk -- heavy, machine-generated trees an
 * agent should never need to grep, and which would otherwise blow the cap. */
const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "_build",
  "deps",
  ".next",
]);

/** Recursively collect file paths under `dir` (absolute), skipping
 * {@link SKIP_DIRS}. Stops collecting once `limit` files are gathered to bound
 * the walk on huge trees. */
function walkFiles(dir: string, limit: number, acc: string[] = []): string[] {
  if (acc.length >= limit) return acc;
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const entry of entries) {
    if (acc.length >= limit) break;
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walkFiles(join(dir, entry.name), limit, acc);
    } else if (entry.isFile()) {
      acc.push(join(dir, entry.name));
    }
  }
  return acc;
}

/** Pure core: confine the search path, screen the pattern for obvious ReDoS
 * shapes ({@link screenPattern}), walk files, match each line against the
 * regex, cap the result. Throws {@link ToolGuardError} on path escape or a
 * rejected pattern, or {@link SyntaxError} for an otherwise-invalid pattern. */
export function runGrep(root: string, args: GrepArgs): GrepResult {
  const base = confinePath(root, args.path ?? ".");
  // BEST-EFFORT ReDoS pre-screen (see screenPattern): a sync RegExp can't be
  // interrupted, so reject obvious catastrophic shapes before compiling rather
  // than risk blocking the gather loop. Surfaced as a ToolGuardError so the
  // agent reads the message and adapts instead of the loop throwing.
  const danger = screenPattern(args.pattern);
  if (danger !== undefined) throw new ToolGuardError(danger);
  const re = new RegExp(args.pattern);
  const maxMatches = args.maxMatches ?? DEFAULT_MAX_MATCHES;

  // Walk a generous file budget so the match cap (not the file cap) is what the
  // agent normally sees as the limiting factor.
  const files = walkFiles(base, 5_000);
  // Bound memory: keep at most `maxMatches` hit lines, but keep counting every
  // match so `matchCount` (and the derived truncation marker) is accurate.
  const hits: string[] = [];
  let matchCount = 0;

  for (const file of files) {
    let content: string;
    try {
      content = readFileSync(file, "utf8");
    } catch {
      continue; // unreadable -- skip silently
    }
    // A NUL byte is the cheapest, highest-signal "this is binary" tell (mirrors
    // the intake decode heuristic) -- skip rather than emit garbled matches.
    if (content.includes("\0")) continue;
    const rel = relative(root, file);
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? "";
      if (re.test(line)) {
        matchCount++;
        // Stop appending past the cap; `matchCount` keeps the true total.
        if (hits.length < maxMatches) hits.push(`${rel}:${i + 1}:${line}`);
      }
    }
  }

  // Derive truncation from the true total, not from the (capped) stored hits.
  const omitted = matchCount - hits.length;
  const truncated = omitted > 0;
  const text = truncated
    ? `${hits.join("\n")}\n... truncated, ${omitted} more ${omitted === 1 ? "match" : "matches"}`
    : hits.join("\n");
  return { text, matchCount, truncated };
}

const grepSchema = z.object({
  pattern: z.string().describe("A JavaScript regular expression to search for."),
  path: z
    .string()
    .optional()
    .describe(
      "Sub-path under the analysis root to search (root-confined). Defaults to the whole root.",
    ),
});

/** AI-SDK `grep` tool bound to `root`. Returns `relpath:line:match` lines,
 * truncated with a marker past the match cap. */
export function createGrepTool(root: string): Tool {
  return tool({
    description:
      "Search file contents under the analysis root for a JS regex. Returns matching 'path:line:text' results, truncated with a 'truncated, N more lines' marker if many. Read-only.",
    inputSchema: grepSchema,
    execute: ({ pattern, path }) => {
      try {
        return runGrep(root, { pattern, path }).text;
      } catch (err) {
        if (err instanceof ToolGuardError) return err.message;
        if (err instanceof SyntaxError) return `Invalid pattern: ${err.message}`;
        throw err;
      }
    },
  });
}
