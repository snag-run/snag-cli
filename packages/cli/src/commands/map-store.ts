import { execFile } from "node:child_process";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

// The committed on-disk map store — where Snag Maps live and how they are
// written. Shared by the intake (`ingest`), the transport (`push`), and the
// dispatch (`map`), so it lives in its own module with no dependency on any of
// them (keeping the command graph acyclic). Two concerns:
//
//   1. Addressing — the canonical flat path a subject maps to under `.snag/maps/`
//      (ADR 0010 Amendment, #368): one file per subject, git history the version
//      axis. Path subjects mirror their source path; capabilities live under a
//      reserved `@capability/<slug>` namespace.
//   2. Writing — an atomic write (temp file + rename) and a best-effort
//      gitignore check, so a write is never half-applied and a swallowed-by-
//      gitignore map is surfaced.

/** Where Snag Maps live, relative to the repo root. v1 hardcodes this. */
export const MAPS_DIR = ".snag/maps";

/**
 * The mirrored parent directory for a path subject (`document`/`module`) —
 * `.snag/maps/<mirrored-source-without-ext>` (POSIX-normalized, extension
 * dropped, leading `./` stripped). The internal building block for
 * {@link mapFileFor}; the canonical map file lives *beside* this path (with a
 * `.json` suffix), not inside it as a folder of snapshots.
 */
export function mapDirFor(docPath: string): string {
  const normalized = docPath.replace(/^\.\/+/, "").replace(/\\/g, "/");
  const withoutExt = normalized.replace(/\.[^./]+$/, "");
  return `${MAPS_DIR}/${withoutExt}`;
}

/**
 * The canonical **flat-file** path for a subject — one file per subject,
 * overwritten in place each run, with git history as the sole version axis
 * (ADR 0010 Amendment 2026-07-06, #368):
 *
 *   docs/prd/foo.md            →  .snag/maps/docs/prd/foo.json
 *   packages/auth/login.ts     →  .snag/maps/packages/auth/login.json
 *   @capability/map-reconcile  →  .snag/maps/@capability/map-reconcile.json
 *
 * `ingest` writes it (reconciling against the file already here as its prior),
 * and `push` sends this exact committed file — no per-run `<generatedAt>.json`
 * timeline, no folder-of-snapshots. `meta.generatedAt` stays a document field
 * (ordering/provenance) but no longer reaches the path. Accepts a source path or
 * a reserved capability key; both derive via {@link mapDirFor}.
 */
export function mapFileFor(subject: string): string {
  return `${mapDirFor(subject)}.json`;
}

/**
 * Slugify a capability name into a filesystem-safe single path segment under
 * `.snag/maps/`. The *real* name lives in `subject.title` and the discovered
 * scope in `subject.ref`, so the slug is only for an on-disk address — it never
 * has to round-trip. Lowercased, non-`[a-z0-9]` runs collapsed to single `-`,
 * trimmed; a name that slugs to nothing (e.g. all punctuation) falls back to a
 * stable placeholder so the path is always a clean, root-confined segment (no
 * `/`, no `..`, no spaces).
 */
export function capabilitySlug(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug === "" ? "capability" : slug;
}

/**
 * The reserved on-disk namespace segment for non-path subject keys (ADR 0010).
 * A capability groups by a slug of its typed name, which — unlike a
 * `document`/`module` — is NOT a mirrored source path, so it must not share the
 * flat `.snag/maps/<mirrored-path>/` space (a capability named `src` would
 * otherwise collide with the real `src/` tree). Living under this reserved prefix
 * keeps them apart; the leading `@` signals "not a source path" and a real
 * mirrored path would only collide by having a literal top-level `@capability/`
 * source directory (accepted at n=1 — user-controlled, vanishingly unlikely).
 */
export const CAPABILITY_NS = "@capability";

/**
 * The canonical subject key for a capability (ADR 0010): the reserved namespace
 * segment + a slug of the typed name. This one string is BOTH the on-disk
 * address (under `.snag/maps/`) that `ingest` writes to and `push capability`
 * reads from, AND the `subject_ref` the backend groups the Snapshot timeline by
 * — so two runs of the same-named capability (whose discovered file set, and
 * thus `subject.ref`, varies run-to-run) land in one timeline. Trim-invariant
 * (the slug collapses surrounding whitespace), so the write and read sides always
 * derive the same key from the same name.
 */
export function capabilitySubjectKey(name: string): string {
  return `${CAPABILITY_NS}/${capabilitySlug(name)}`;
}

/**
 * The git seam — does git ignore `outRel` (relative to `cwd`)?
 *
 * Returns `true` when the path is git-ignored, `false` when it is tracked /
 * not ignored, and `null` when the question can't be answered (not a git repo,
 * git unavailable). Implementations must never throw: an ignore check is a
 * best-effort warning, never a reason to fail a write.
 */
export type CheckIgnoredFn = (
  outRel: string,
  cwd: string,
) => Promise<boolean | null>;

/**
 * Write `contents` to `outAbs` atomically: stage it in a sibling temp file,
 * then `rename` over the target. `rename` is atomic on a single POSIX
 * filesystem, so readers — and a second concurrent run — see either the old
 * map or the new one in full, never a truncated splice. The temp file is
 * removed on failure so a crashed write leaves no debris.
 */
export async function writeAtomic(
  outAbs: string,
  contents: string,
): Promise<void> {
  const dir = dirname(outAbs);
  await mkdir(dir, { recursive: true });
  // A pid + random suffix keeps concurrent runs from racing on the temp name.
  const tmp = join(
    dir,
    `.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`,
  );
  try {
    await writeFile(tmp, contents, "utf8");
    await rename(tmp, outAbs);
  } catch (cause) {
    await rm(tmp, { force: true });
    throw cause;
  }
}

/**
 * Default `CheckIgnoredFn`: ask git whether `outRel` is ignored. `git
 * check-ignore` exits 0 (with the path on stdout) when ignored, 1 when not,
 * and 128 outside a git repo / on other git errors. Anything unexpected — git
 * missing, not a repo — is swallowed to `null`; an ignore check never blocks a
 * write.
 */
export async function gitCheckIgnored(
  outRel: string,
  cwd: string,
): Promise<boolean | null> {
  try {
    await execFileAsync("git", ["check-ignore", "--quiet", outRel], { cwd });
    return true; // exit 0 — ignored
  } catch (cause) {
    // execFile rejects with an Error carrying the exit `code` for non-zero.
    const code = (cause as { code?: unknown }).code;
    if (code === 1) return false; // not ignored
    return null; // 128 (no repo) / ENOENT (no git) / anything else
  }
}
