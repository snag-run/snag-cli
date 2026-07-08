import { realpathSync, lstatSync, readlinkSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";

// Root-confinement — the load-bearing correctness guardrail for the read-only
// agent tools (#82 / cli-v1.md tool contract). Every path arg an agent hands a
// tool is resolved against the analysis root and rejected if it escapes:
//   - `..` traversal above the root,
//   - an absolute path outside the root,
//   - a symlink (file or intermediate dir) that resolves outside the root.
// The guard is pure-ish (one filesystem realpath probe) and unit-testable in
// isolation, mirroring the doc-path guard the CLI already applies in map.ts.

/** Thrown when a tool argument fails a guard (path escape today; the single
 * error type the tools surface for any guard rejection). */
export class ToolGuardError extends Error {
  override readonly cause?: unknown;
  constructor(message: string, options?: { cause?: unknown }) {
    super(message);
    this.name = "ToolGuardError";
    this.cause = options?.cause;
  }
}

/** True when `child` is the same path as, or nested inside, `parent`. Uses
 * `relative` rather than a string `startsWith` so a sibling that merely shares
 * the root as a string prefix (`/repo` vs `/repo-sibling`) is not accepted. */
function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * Resolve `candidate` against the analysis `root` and return its absolute,
 * confined form. Throws {@link ToolGuardError} if the path escapes the root by
 * lexical traversal, absolute escape, or symlink target.
 *
 * The lexical check (`resolve` + {@link isInside}) catches `..`/absolute
 * escapes without touching the filesystem. The symlink check resolves the
 * nearest existing ancestor's real path (so it works for not-yet-existing
 * leaves too) and re-confines that — a symlink pointing out of the root, or a
 * path *through* a symlinked directory that escapes, is rejected.
 */
export function confinePath(root: string, candidate: string): string {
  const rootAbs = resolve(root);
  const target = resolve(rootAbs, candidate);

  if (!isInside(rootAbs, target)) {
    throw new ToolGuardError(
      `path escapes the analysis root: ${candidate} (resolved to ${target}, outside ${rootAbs})`,
    );
  }

  // Symlink check: the real (symlink-resolved) location of the target — or of
  // its nearest existing ancestor when the leaf does not yet exist — must still
  // be inside the real root. This catches a symlink whose target is outside the
  // root and a path that passes through a symlinked directory.
  const realRoot = safeRealpath(rootAbs);
  const realTarget = nearestRealpath(target);
  if (!isInside(realRoot, realTarget)) {
    throw new ToolGuardError(
      `path escapes the analysis root via a symlink: ${candidate} (real path ${realTarget} is outside ${realRoot})`,
    );
  }

  return target;
}

/** realpath that returns the input unchanged if the path does not exist (so a
 * caller probing a not-yet-created file isn't rejected for nonexistence). */
function safeRealpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

/** Real path of `p`, falling back to the real path of the nearest existing
 * ancestor with the remaining (nonexistent) segment re-appended. Lets the guard
 * confine paths whose leaf has not been created yet while still resolving any
 * symlinks in the existing portion of the path.
 *
 * Crucially, a *broken* symlink (one that exists as a link but whose target
 * does not) is resolved via {@link readlinkSync} rather than treated as "keep
 * climbing": otherwise a leaf symlink under the root pointing at a missing path
 * outside the root would be reconstructed lexically inside the root and wrongly
 * accepted. */
function nearestRealpath(p: string): string {
  let current = p;
  // Walk up until an existing ancestor is found; bounded by the filesystem root.
  for (;;) {
    try {
      const real = realpathSync(current);
      if (current === p) return real;
      // Re-append the part of `p` below the resolved ancestor.
      const tail = relative(current, p);
      return resolve(real, tail);
    } catch {
      // `realpathSync` failed: either `current` doesn't exist at all, or it's a
      // symlink whose target is missing (broken link). Distinguish via lstat so
      // a broken link's *target* is confined instead of the link's own location.
      const link = readBrokenLink(current);
      if (link !== undefined) {
        // Resolve the (possibly relative) link target against the link's dir,
        // re-append any tail below `current`, and confine that.
        const targetAbs = resolve(dirname(current), link);
        const tail = current === p ? "" : relative(current, p);
        return tail === "" ? targetAbs : resolve(targetAbs, tail);
      }
      const parent = resolve(current, "..");
      if (parent === current) return p; // reached fs root, nothing existed
      current = parent;
    }
  }
}

/** If `p` is itself a symlink (even a broken one whose target is missing),
 * return its raw link target; otherwise `undefined`. */
function readBrokenLink(p: string): string | undefined {
  try {
    if (lstatSync(p).isSymbolicLink()) return readlinkSync(p);
  } catch {
    // not a symlink / doesn't exist
  }
  return undefined;
}
