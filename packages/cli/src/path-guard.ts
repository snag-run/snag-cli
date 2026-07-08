import { lstatSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

// Maps-tree symlink guard (#162). Committed Snag Maps are never legitimately
// symlinks, so both the read path (`snag view` serving `.snag/maps/*.json`) and
// the write path (the map writer) reject ANY symlink inside the maps tree rather
// than resolving it. A symlink there could redirect a served read to an arbitrary
// file, or a write to outside `.snag`. This is the deliberately strict "no
// symlinks at all" policy — simpler and safer than resolve-and-reconfine for a
// directory that should only ever hold plain JSON files.

/**
 * True when any path segment strictly below `base` down to `abs` (inclusive) is
 * a symlink.
 *
 * `base` is the boundary, NOT part of the protected path: callers pass the repo
 * root, so every segment of the maps tree under it — `.snag`, `.snag/maps`, the
 * per-source folders, and the map file itself — is walked and rejected if it is a
 * symlink (#164: a symlinked maps-tree root must not slip through).
 * `base` itself is deliberately not checked, so a project that legitimately lives
 * under a symlinked path (a symlinked repo dir or `$HOME`) is never rejected; only
 * symlinks *inside* the tree are caught.
 *
 * Segments that don't exist yet are skipped: a not-yet-created leaf is fine for
 * the write path (the real directories are created fresh), and the read path
 * checks existence separately.
 */
export function hasSymlinkWithin(base: string, abs: string): boolean {
  const baseAbs = resolve(base);
  const rel = relative(baseAbs, resolve(abs));
  // `abs` is the base itself or outside it — nothing within the tree to check.
  if (rel === "" || rel.startsWith("..")) return false;
  let cur = baseAbs;
  for (const seg of rel.split(sep)) {
    cur = join(cur, seg);
    try {
      if (lstatSync(cur).isSymbolicLink()) return true;
    } catch {
      // Segment doesn't exist yet — nothing to redirect through here.
    }
  }
  return false;
}
