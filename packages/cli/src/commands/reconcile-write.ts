import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  applyReconcile,
  extractHeadings,
  extractSymbols,
  isCodeIntakeKind,
  parseFailureMap,
  reconcile,
  scopePathsFromRef,
  type AnchorVocab,
  type FailureMap,
} from "@snag-run/core";

// reconcile-on-write (#307) — "generation proposes, reconcile disposes, git
// records the delta" (ADR 0002).
//
// `snag map` mints fresh LLM ids every run, so a regenerated map of an unchanged
// subject would churn every node id and produce a noisy git diff. This module is
// the CLI-side glue that, just before the write, reads the committed PRIOR map
// for the same subject — the single canonical file this run overwrites in place
// (ADR 0010 Amendment, #368) — reconciles the fresh PROPOSAL against it (engine
// `reconcile()` + `applyReconcile()`), and returns the reconciled map to persist
// — so carried nodes keep their prior ids and the committed artifact has a
// stable, low-churn history.
//
// The engine stays source-free: reconcile() needs the subject's closed anchor
// vocabulary (headings for a doc, symbols for code), which the caller extracts
// from the artifact on disk. Building that vocab is the one source-reading step
// the CLI owns here.
//
// Best-effort by construction: a missing prior, an unreadable/corrupt prior, a
// vocab that anchors nothing, or any reconcile hiccup all fall back to writing
// the raw proposal unchanged (current behaviour). A reconcile failure must never
// lose the freshly generated map — it only forfeits the id-carry for that run.

/** A previously committed map discovered on disk, with the file it came from. */
interface PriorMap {
  readonly file: string;
  readonly map: FailureMap;
}

/**
 * Read and parse the committed PRIOR map for the subject — the single canonical
 * file already at `fileAbs`, the one this run overwrites in place. Git history is
 * the version axis, so the prior is simply the file currently on disk, not a
 * newest-sibling scan (ADR 0010 Amendment, #368). Returns `null` when it's
 * missing (first run) or fails to parse as a valid map (best-effort: a corrupt
 * prior must not block the write).
 */
async function readPriorMap(fileAbs: string): Promise<PriorMap | null> {
  try {
    const raw = await readFile(fileAbs, "utf8");
    return { file: fileAbs, map: parseFailureMap(JSON.parse(raw)) };
  } catch {
    return null; // missing (first run) / unreadable / malformed → no prior
  }
}

/**
 * Build the closed {@link AnchorVocab} reconcile keys on, from the subject's
 * source artifact on disk:
 *
 *   - doc subjects (`document`/`process`/`pull_request`) → H2/H3 headings of the
 *     source markdown (resolved via `srcRel`).
 *   - code subjects (`module`/`capability`) → named symbols extracted from each
 *     file in `subject.ref` (a comma-joined path set). NOTE: `extractSymbols` is
 *     a naive `function`-declaration scanner — it misses arrow consts, class
 *     methods, and non-TS languages, so code subjects carry fewer ids than docs.
 *     That's an accepted v1 limitation (richer symbol resolution is #290); when
 *     the vocab is thin, reconcile simply carries less.
 *
 * Returns `null` when the artifact can't be read or yields no vocabulary — the
 * caller then writes the proposal unchanged.
 */
async function buildVocab(
  proposal: FailureMap,
  cwd: string,
  srcRel: string,
): Promise<AnchorVocab | null> {
  const kind = proposal.subject.kind;

  if (!isCodeIntakeKind(kind)) {
    // Doc subject: the artifact is the single source file we were pointed at.
    try {
      const markdown = await readFile(resolve(cwd, srcRel), "utf8");
      const headings = extractHeadings(markdown);
      return headings.length > 0 ? { kind: "headings", headings } : null;
    } catch {
      return null;
    }
  }

  // Code subject: the artifact is the file set recorded in `subject.ref`. Read
  // each, scan for symbols, and merge. A file that vanished or won't read is
  // skipped (best-effort) rather than aborting the whole reconcile.
  const paths = [...scopePathsFromRef(proposal.subject.ref)];
  if (paths.length === 0) return null;
  const symbols = [];
  for (const path of paths) {
    try {
      const source = await readFile(resolve(cwd, path), "utf8");
      symbols.push(...extractSymbols(path, source));
    } catch {
      // skip unreadable scope file
    }
  }
  return symbols.length > 0 ? { kind: "symbols", symbols } : null;
}

/** A non-fatal note the caller can surface (e.g. how many ids carried). */
export interface ReconcileOutcome {
  /** The map to persist — the reconciled result, or the unchanged proposal. */
  readonly map: FailureMap;
  /** Number of node ids carried from the prior (0 when no reconcile happened). */
  readonly carried: number;
  /** The prior map file reconciled against, when one was found and applied. */
  readonly priorFile?: string;
}

/**
 * Reconcile a freshly generated `proposal` against the most-recent committed
 * prior map for its subject, returning the map to persist.
 *
 * `outAbs` is the absolute path the proposal will be written to; the file already
 * there (which this run overwrites in place) is the prior. With no prior (first
 * run), or if anything in the reconcile path fails, the proposal is returned
 * unchanged — the caller's write behaviour is identical to before, so a reconcile
 * hiccup never loses the generated map.
 */
export async function reconcileAgainstPrior(
  proposal: FailureMap,
  opts: { cwd: string; srcRel: string; outAbs: string },
): Promise<ReconcileOutcome> {
  const prior = await readPriorMap(opts.outAbs);
  if (!prior) return { map: proposal, carried: 0 };

  const anchors = await buildVocab(proposal, opts.cwd, opts.srcRel);
  if (!anchors) return { map: proposal, carried: 0 };

  // Defensive: a reconcile/apply failure (e.g. a re-validation error from a
  // carried id collision) must not lose the proposal. Fall back to the raw map.
  try {
    const delta = reconcile(prior.map, proposal, { anchors });
    if (delta.carried.length === 0) return { map: proposal, carried: 0 };
    return {
      map: applyReconcile(proposal, delta),
      carried: delta.carried.length,
      priorFile: prior.file,
    };
  } catch {
    return { map: proposal, carried: 0 };
  }
}
