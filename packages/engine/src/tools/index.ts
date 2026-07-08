import type { Tool } from "ai";
import { createReadTool } from "./read.js";
import { createGrepTool } from "./grep.js";
import { createGlobTool } from "./glob.js";
import { createGitDiffTool, createGitLogTool } from "./git.js";

// The five read-only agent tools (#82 / epic #62). EXACTLY five -- read, grep,
// glob, git_diff, git_log -- on the no-execution floor. They are defined and
// guarded here; the gather loop that hands them to the model is a separate
// slice (#83). Adding a sixth tool, or any write/exec tool, is out of scope.

export { confinePath, ToolGuardError } from "./root-confine.js";
export {
  capLines,
  capBytes,
  DEFAULT_MAX_LINES,
  DEFAULT_MAX_BYTES,
  type CappedResult,
} from "./caps.js";

export { runRead, createReadTool, type ReadArgs } from "./read.js";
export {
  runGrep,
  screenPattern,
  createGrepTool,
  DEFAULT_MAX_MATCHES,
  type GrepArgs,
  type GrepResult,
} from "./grep.js";
export {
  runGlob,
  createGlobTool,
  type GlobArgs,
  type GlobResult,
} from "./glob.js";
export {
  runGitDiff,
  runGitLog,
  createGitDiffTool,
  createGitLogTool,
  type GitDiffArgs,
  type GitLogArgs,
  type GitResult,
} from "./git.js";

/** The fixed set of read-only tool names. */
export const AGENT_TOOL_NAMES = [
  "read",
  "grep",
  "glob",
  "git_diff",
  "git_log",
] as const;

export type AgentToolName = (typeof AGENT_TOOL_NAMES)[number];

export interface AgentToolsOptions {
  /** The analysis root every path arg is confined to (the trusted local repo). */
  root: string;
}

/** The five read-only agent tools, each bound to one analysis `root` and keyed
 * by its tool name -- ready to hand to an AI-SDK `generateText` call (the loop
 * itself lives in #83). */
export type AgentTools = Record<AgentToolName, Tool>;

/**
 * Build the five read-only AI-SDK tools confined to `root`. Returns exactly
 * `read`, `grep`, `glob`, `git_diff`, `git_log` -- no more, no fewer.
 */
export function createAgentTools(options: AgentToolsOptions): AgentTools {
  const { root } = options;
  return {
    read: createReadTool(root),
    grep: createGrepTool(root),
    glob: createGlobTool(root),
    git_diff: createGitDiffTool(root),
    git_log: createGitLogTool(root),
  };
}
