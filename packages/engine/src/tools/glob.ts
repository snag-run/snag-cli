import { readdirSync, type Dirent } from "node:fs";
import { join, relative, sep } from "node:path";
import { z } from "zod";
import { tool, type Tool } from "ai";
import { capLines, DEFAULT_MAX_LINES } from "./caps.js";
import { confinePath, ToolGuardError } from "./root-confine.js";

// `glob` -- list files under the analysis root matching a glob pattern,
// returning root-relative paths. In-process walk + a small glob->RegExp
// translation (supports `*`, `**`, `?`); no shell execution. Read-only.

export interface GlobArgs {
  pattern: string;
  maxResults?: number;
}

export interface GlobResult {
  paths: string[];
  text: string;
  truncated: boolean;
}

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "_build",
  "deps",
  ".next",
]);

/** Translate a glob to an anchored RegExp. `**` matches across directory
 * separators, `*` matches within a segment, `?` matches one non-separator char.
 * Every other regex metacharacter is escaped. */
function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i] ?? "";
    if (c === "*") {
      if (glob[i + 1] === "*") {
        re += ".*";
        i++;
        if (glob[i + 1] === "/") i++; // consume the slash after `**`
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else if ("\\^$.|+()[]{}".includes(c)) {
      re += `\\${c}`;
    } else {
      re += c;
    }
  }
  return new RegExp(`^${re}$`);
}

/** Lexical base segment of a glob (the directory prefix before the first
 * wildcard), so the walk can be rooted there and `..` in that prefix is caught
 * by {@link confinePath}. */
function baseOf(glob: string): string {
  const firstWild = glob.search(/[*?]/);
  const head = firstWild === -1 ? glob : glob.slice(0, firstWild);
  const slash = head.lastIndexOf("/");
  return slash === -1 ? "." : head.slice(0, slash);
}

function walkRel(
  absDir: string,
  root: string,
  limit: number,
  acc: string[] = [],
): string[] {
  if (acc.length >= limit) return acc;
  let entries: Dirent[];
  try {
    entries = readdirSync(absDir, { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const entry of entries) {
    if (acc.length >= limit) break;
    const abs = join(absDir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walkRel(abs, root, limit, acc);
    } else if (entry.isFile()) {
      // Normalize to POSIX separators: `globToRegExp` only matches `/`, and on
      // Windows `relative` yields backslashes. No-op on POSIX.
      acc.push(relative(root, abs).split(sep).join("/"));
    }
  }
  return acc;
}

/** Pure core: confine the glob's lexical base, walk it, keep root-relative
 * paths matching the glob, cap the result. Throws {@link ToolGuardError} when
 * the base escapes the root. */
export function runGlob(root: string, args: GlobArgs): GlobResult {
  // Confine the base first so `../*` is rejected before any walk.
  const baseAbs = confinePath(root, baseOf(args.pattern));
  const re = globToRegExp(args.pattern);
  const max = args.maxResults ?? DEFAULT_MAX_LINES;

  const all = walkRel(baseAbs, root, 10_000);
  const matched = all.filter((p) => re.test(p)).sort();
  const capped = capLines(matched, max);
  return {
    paths: matched.slice(0, max),
    text: capped.text,
    truncated: capped.truncated,
  };
}

const globSchema = z.object({
  pattern: z
    .string()
    .describe(
      "A glob pattern (supports *, **, ?) matched against root-relative file paths.",
    ),
});

/** AI-SDK `glob` tool bound to `root`. Returns newline-separated root-relative
 * paths, truncated with a marker if many match. */
export function createGlobTool(root: string): Tool {
  return tool({
    description:
      "List files under the analysis root matching a glob pattern (*, **, ?). Returns root-relative paths, truncated with a 'truncated, N more lines' marker if many. Read-only.",
    inputSchema: globSchema,
    execute: ({ pattern }) => {
      try {
        return runGlob(root, { pattern }).text;
      } catch (err) {
        if (err instanceof ToolGuardError) return err.message;
        throw err;
      }
    },
  });
}
