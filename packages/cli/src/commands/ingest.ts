import { readFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import {
  capabilitySubjectKey,
  gitCheckIgnored,
  mapFileFor,
  MAPS_DIR,
  writeAtomic,
  type CheckIgnoredFn,
} from "./map-store.js";
import {
  failureMapSchema,
  lintGeneration,
  type FailureMap,
} from "@snag-run/core";
import { hasSymlinkWithin } from "../path-guard.js";
import { reconcileAgainstPrior } from "./reconcile-write.js";

// `snag map ingest <json>` — the key-free, OFFLINE intake door for a map a
// coding agent (the `snag-map` skill) already produced. It is the back half of
// `snag map`'s generate→persist pipeline with the engine call swapped for
// reading the skill's JSON off disk: validate as a write-gate, derive the
// canonical flat path from the map's OWN subject, reconcile node ids against the
// file already there, and atomically write it. So a skill-produced map lands
// byte-for-byte where an engine-produced one would (ADR 0010 Amendment, #368),
// and `snag view` / `snag push` see it identically.
//
// This is the harness-agnostic seam of the harness-deprecation work (#88/#369):
// any harness (`claude-code`/`codex`/future) that can emit a `failure-map/v1`
// document comes through here; `meta.harness` records which one, and nothing
// branches on it. No provider key, no network — `push` stays the networked,
// key-holding transport; ingest never touches either.
//
// Provenance is TRUSTED, not recomputed: the emitting harness stamps
// `subject.sourceSha` and `meta.harness`, and ingest persists them as-is. Ingest
// is offline and may run when the source is absent or in a different state, so
// re-hashing here would be both impossible in general and a provenance lie. The
// only source reads are reconcile's own best-effort anchor-vocab building
// (reconcile-write.ts), which already degrades to "carry nothing" on any miss.
//
// Seams (injectable for tests; real fs/git by default): `readInput` (the JSON
// file's bytes) and `checkIgnored` (the post-write gitignore warning).

/** The file-read seam — the raw bytes of the skill-emitted JSON (default: fs). */
export type ReadInputFn = (absPath: string) => Promise<string>;

export interface RunIngestDeps {
  /** Working directory the input + output paths resolve against (default: process.cwd()). */
  cwd?: string;
  /** Injectable read of the skill-emitted JSON (default: `fs/promises` readFile, utf8). */
  readInput?: ReadInputFn;
  /** Injectable git ignore check (default: `git check-ignore` via `execFile`). */
  checkIgnored?: CheckIgnoredFn;
  /** Stdout sink (default: console.log). */
  log?: (message: string) => void;
  /** Stderr sink (default: console.error). */
  error?: (message: string) => void;
}

/**
 * Derive the canonical flat map path (repo-root-relative) from a validated map's
 * own subject, mirroring the write side of `snag map` / the read side of
 * `snag push`:
 *
 *   - `capability` → the reserved `@capability/<slug>` key from `subject.title`
 *     (its `ref` is a discovered file set that varies run-to-run, so it can't
 *     address the file), via {@link capabilitySubjectKey}.
 *   - every other kind (`document`/`module`/`process`/…) → its `subject.ref`,
 *     the mirrored source path.
 *
 * Returns `{ error }` when a non-capability subject has no `ref` (nothing to
 * derive a path from) — a malformed intake, aborted before any write.
 */
export function pathForSubject(
  subject: FailureMap["subject"],
): { file: string } | { error: string } {
  if (subject.kind === "capability") {
    return { file: mapFileFor(capabilitySubjectKey(subject.title)) };
  }
  const ref = subject.ref;
  if (ref === undefined || ref.trim() === "") {
    return {
      error: `subject.ref is required to derive a map path for kind "${subject.kind}"`,
    };
  }
  return { file: mapFileFor(ref) };
}

/**
 * Run `snag map ingest <json>`. Returns a process exit code (0 success, 1 on any
 * read/parse/schema/confinement/write failure). Nothing is written unless the
 * document passes the HARD schema gate, so a malformed intake never leaves a
 * partial or invalid map on disk.
 */
export async function runIngest(
  file: string | undefined,
  deps: RunIngestDeps = {},
): Promise<number> {
  const log = deps.log ?? ((m: string) => console.log(m));
  const error = deps.error ?? ((m: string) => console.error(m));

  if (!file || file.trim() === "") {
    error("usage: snag map ingest <json>");
    error("  <json>  path to a skill-emitted failure-map/v1 JSON document");
    return 1;
  }

  const cwd = deps.cwd ?? process.cwd();
  const read = deps.readInput ?? ((p: string) => readFile(p, "utf8"));
  const checkIgnored = deps.checkIgnored ?? gitCheckIgnored;

  // --- Read the emitted document -------------------------------------------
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

  // --- Write-gate: HARD schema, then SOFT lint (mirrors `snag map validate`) -
  // The same two-tier gate the generate path runs. A schema failure is fatal —
  // report each issue with its path and abort with nothing written. Soft-lint
  // warnings surface on STDERR but never block the write (a clean schema is a
  // persistable map, exactly as with an engine-produced one).
  const result = failureMapSchema.safeParse(parsed);
  if (!result.success) {
    error(`Invalid Snag Map: ${file}`);
    for (const issue of result.error.issues) {
      const at = issue.path.length > 0 ? issue.path.join(".") : "(root)";
      error(`  - ${at}: ${issue.message}`);
    }
    return 1;
  }
  const doc: FailureMap = result.data;
  for (const w of lintGeneration(doc)) {
    const at = w.nodeId ? ` [${w.nodeId}]` : "";
    error(`Warning${at} (${w.code}): ${w.message}`);
  }

  // --- Derive the canonical flat path from the map's own subject -----------
  const target = pathForSubject(doc.subject);
  if ("error" in target) {
    error(`Cannot ingest ${file}: ${target.error}`);
    return 1;
  }
  const outRel = target.file;
  const outAbs = join(cwd, outRel);

  // Confine the derived path to the maps tree under cwd: `subject.ref` is
  // attacker-influenced (it rode in on the JSON), and a `..`-escaping ref would
  // otherwise steer the atomic write outside `.snag/maps`.
  const mapsRoot = join(cwd, MAPS_DIR);
  const within = relative(mapsRoot, outAbs);
  if (within.startsWith("..") || isAbsolute(within)) {
    error(
      `Cannot ingest ${file}: derived path ${outRel} escapes ${MAPS_DIR}`,
    );
    return 1;
  }
  // Reject any symlink in the maps tree before writing (#162/#164): a symlinked
  // component could redirect the atomic write outside `.snag`. Boundary is cwd.
  if (hasSymlinkWithin(cwd, outAbs)) {
    error(
      `Could not write map to ${outRel}: a symlink in the ${MAPS_DIR} tree is not allowed`,
    );
    return 1;
  }

  // --- Reconcile against the committed prior, then atomic-write -------------
  // Carry the prior file's stable node ids onto this intake so re-ingesting the
  // same subject is a low-churn git delta, not a full id re-mint. Best-effort:
  // any hiccup writes the raw document unchanged (reconcile-write.ts). `srcRel`
  // is the doc's own `subject.ref` — the markdown path a doc subject anchors its
  // vocab from; code subjects ignore it and read `subject.ref`'s scope instead.
  const reconciled = await reconcileAgainstPrior(doc, {
    cwd,
    srcRel: doc.subject.ref ?? "",
    outAbs,
  });

  try {
    await writeAtomic(outAbs, `${JSON.stringify(reconciled.map, null, 2)}\n`);
  } catch (cause) {
    error(`Could not write map to ${outRel}: ${messageOf(cause)}`);
    return 1;
  }

  log(`Ingested Snag Map: ${outRel}`);

  // Best-effort gitignore warning: the write succeeded, but a `.gitignore` rule
  // that swallows the output means it never commits and `push`/`view` never see
  // it. Warn (non-fatally) so the user can drop the rule and version the map.
  if ((await checkIgnored(outRel, cwd)) === true) {
    error(
      `Warning: wrote map but ${outRel} is git-ignored — it won't be committed. ` +
        `Remove the ignore rule to version it.`,
    );
  }

  return 0;
}

/** Extract a human-readable message from a thrown value (Error or otherwise). */
function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
