import { execFileSync } from "node:child_process";
import { z } from "zod";
import { tool, type Tool } from "ai";
import { capLines, DEFAULT_MAX_LINES } from "./caps.js";
import { confinePath, ToolGuardError } from "./root-confine.js";

// `git_diff` / `git_log` -- agent-callable read-only git introspection (NOT a
// forced pre-step; the agent pulls "what changed / when & why" only when
// relevant per the cli-v1.md tool contract). These stay on the no-execution
// floor: they shell out to `git` with a *fixed* read-only subcommand argv (no
// shell, no string interpolation), so there is no untrusted-command surface.
// Path args are root-confined like every other tool.

export interface GitDiffArgs {
  /** Revision/ref to diff from (e.g. `HEAD~1`, a branch). Validated below. */
  from?: string;
  /** Revision/ref to diff to. */
  to?: string;
  /** Limit the diff to a sub-path (root-confined). */
  path?: string;
  maxLines?: number;
}

export interface GitLogArgs {
  /** Number of commits to show (clamped). */
  count?: number;
  /** Limit the log to a sub-path (root-confined). */
  path?: string;
  maxLines?: number;
}

export interface GitResult {
  text: string;
  truncated: boolean;
}

/** Revisions/refs may only contain a conservative safe character set. Even
 * though argv is passed without a shell (so injection is not possible), this
 * rejects nonsense early and stops a leading `-` arg being read as a git flag. */
const SAFE_REV = /^[A-Za-z0-9_./~^@-]+$/;

function assertSafeRev(rev: string, label: string): void {
  if (rev.startsWith("-") || !SAFE_REV.test(rev)) {
    throw new ToolGuardError(`unsafe ${label} revision: ${rev}`);
  }
}

/** Run a read-only git subcommand in `root` (confirmed inside the repo) and
 * return stdout. Argv is fixed by the caller; `--` terminates options so a
 * path can never be read as a flag.
 *
 * A generous `maxBuffer` comfortably holds the line-cap budget, and a `timeout`
 * plus a non-interactive `env` (`GIT_TERMINAL_PROMPT=0`) keep a pathological
 * repo from hanging or blocking on a credential prompt. If git still exceeds the
 * buffer (ENOBUFS) or times out, we surface whatever stdout was captured so the
 * line cap can still truncate it rather than crashing the agent loop. */
function runGit(root: string, args: string[]): string {
  try {
    return execFileSync("git", ["-C", root, ...args], {
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      timeout: 30_000,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
  } catch (err) {
    // ENOBUFS / timeout (ETIMEDOUT): return any partial stdout the child wrote
    // before being killed so the caller's line cap can truncate it. Re-throw
    // genuine git failures (e.g. not-a-repo) for gitErrorMessage to surface.
    const e = err as { code?: string; stdout?: Buffer | string } | null;
    if (e && (e.code === "ENOBUFS" || e.code === "ETIMEDOUT") && e.stdout != null) {
      return String(e.stdout);
    }
    throw err;
  }
}

/** Pure core: `git diff [from] [to] [-- path]`, root-confined + rev-validated,
 * line-capped. */
export function runGitDiff(root: string, args: GitDiffArgs): GitResult {
  confinePath(root, "."); // confine the repo root itself
  const argv = ["diff"];
  if (args.from) {
    assertSafeRev(args.from, "from");
    argv.push(args.from);
  }
  if (args.to) {
    assertSafeRev(args.to, "to");
    argv.push(args.to);
  }
  if (args.path !== undefined) {
    const abs = confinePath(root, args.path);
    argv.push("--", abs);
  }
  const out = runGit(root, argv);
  const capped = capLines(out.split("\n"), args.maxLines ?? DEFAULT_MAX_LINES);
  return { text: capped.text, truncated: capped.truncated };
}

/** Pure core: `git log --oneline -n count [-- path]`, root-confined,
 * line-capped. */
export function runGitLog(root: string, args: GitLogArgs): GitResult {
  confinePath(root, ".");
  const count = clamp(args.count ?? 50, 1, 1_000);
  const argv = ["log", "--oneline", "--no-color", `-n`, String(count)];
  if (args.path !== undefined) {
    const abs = confinePath(root, args.path);
    argv.push("--", abs);
  }
  const out = runGit(root, argv);
  const capped = capLines(out.split("\n"), args.maxLines ?? DEFAULT_MAX_LINES);
  return { text: capped.text, truncated: capped.truncated };
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, Math.trunc(n)));
}

const gitDiffSchema = z.object({
  from: z.string().optional().describe("Revision/ref to diff from (e.g. HEAD~1)."),
  to: z.string().optional().describe("Revision/ref to diff to (e.g. HEAD)."),
  path: z
    .string()
    .optional()
    .describe("Limit the diff to this root-confined sub-path."),
});

const gitLogSchema = z.object({
  count: z
    .number()
    .int()
    .optional()
    .describe("Number of recent commits to show (default 50)."),
  path: z
    .string()
    .optional()
    .describe("Limit the log to this root-confined sub-path."),
});

/** AI-SDK `git_diff` tool bound to the repo `root`. Read-only. */
export function createGitDiffTool(root: string): Tool {
  return tool({
    description:
      "Show the git diff between two revisions (optionally scoped to a path) inside the analysis root. Use it to understand WHAT changed when reviewing recently-touched code. Read-only.",
    inputSchema: gitDiffSchema,
    execute: ({ from, to, path }) => {
      try {
        return runGitDiff(root, { from, to, path }).text;
      } catch (err) {
        return gitErrorMessage(err);
      }
    },
  });
}

/** AI-SDK `git_log` tool bound to the repo `root`. Read-only. */
export function createGitLogTool(root: string): Tool {
  return tool({
    description:
      "Show recent git commit subjects (optionally scoped to a path) inside the analysis root. Use it to understand WHEN and WHY code changed. Read-only.",
    inputSchema: gitLogSchema,
    execute: ({ count, path }) => {
      try {
        return runGitLog(root, { count, path }).text;
      } catch (err) {
        return gitErrorMessage(err);
      }
    },
  });
}

/** Surface guard rejections + git failures (e.g. not a repo) as a tool message
 * the agent can read, rather than throwing out of the loop. */
function gitErrorMessage(err: unknown): string {
  if (err instanceof ToolGuardError) return err.message;
  const stderr = (err as { stderr?: Buffer | string } | null)?.stderr;
  if (stderr) return `git error: ${String(stderr).trim()}`;
  return `git error: ${err instanceof Error ? err.message : String(err)}`;
}
