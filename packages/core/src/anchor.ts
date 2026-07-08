// Source-anchor normalization for reconcile() (#305, EXP 0001 M1.5 / ADR 0002).
//
// A failure node's free-text `sourceRef` is too noisy to key reconciliation on
// directly (the backend PRD collapsed to 0% exact-carry on raw refs). The lever
// that works is to normalize each ref to the subject's CLOSED vocabulary — the
// document's H2/H3 headings, or the code's enclosing symbol — so that the same
// failure mode lands on the same anchor across regenerations even when the model
// rewords the citation. M1.5 measured this carrying 43%→89% (doc) and 68%→92%
// (code). The anchor is the Layer-1 match key; it replaces the content
// `fingerprint`, which carries ~0% across regenerations (the model rewords prose
// every run) and survives only as a byte-identical fast-path in reconcile().
//
// The engine stays source-free at runtime: the caller supplies the closed
// vocabulary ({@link AnchorVocab}) extracted from the artifact on disk (see
// {@link extractHeadings} / {@link extractSymbols}). This keeps reconcile() pure.

/** Stopwords dropped before token-Jaccard so heading matching keys on the
 * content words, not connective tissue. Ported from the EXP 0001 M1.5 probe. */
const STOPWORDS = new Set(
  (
    "the a an of to and or for with in on at by from is are be this that it as " +
    "into when then than but not no yes via per its their our your you we they"
  ).split(" "),
);

/** Lowercase the text and split into the set of content tokens: alphanumeric
 * runs, longer than one char, that are not stopwords. */
export function tokenize(text: string): Set<string> {
  const out = new Set<string>();
  for (const match of text.toLowerCase().matchAll(/[a-z0-9]+/g)) {
    const token = match[0];
    if (token.length > 1 && !STOPWORDS.has(token)) out.add(token);
  }
  return out;
}

/** Jaccard similarity of two token sets (|A∩B| / |A∪B|). 0 when either is
 * empty or they share nothing. */
export function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const token of a) if (b.has(token)) intersection += 1;
  return intersection / (a.size + b.size - intersection);
}

/**
 * Extract the ordered H2/H3 heading texts from a Markdown document — the closed
 * anchor vocabulary for a document subject. Parenthetical qualifiers and
 * backticks are stripped so the heading matches the way the model tends to cite
 * it (`## Generation (structured output)` → `Generation`).
 */
export function extractHeadings(markdown: string): string[] {
  const out: string[] = [];
  for (const line of markdown.split(/\r?\n/)) {
    const match = /^(#{2,3})\s+(.*)/.exec(line);
    if (match) {
      const heading = match[2]!
        .replace(/\(.*?\)/g, "")
        .replace(/`/g, "")
        .trim();
      if (heading) out.push(heading);
    }
  }
  return out;
}

/** A named symbol and the line it starts on — the closed anchor vocabulary for a
 * code subject. */
export interface SymbolDef {
  readonly file: string;
  readonly line: number;
  readonly name: string;
}

/**
 * Extract named function declarations from a TS/JS source file — the closed
 * anchor vocabulary for a code subject. A deliberately naive port of the M1.5
 * probe: it catches `function foo` / `export async function foo`, the clean
 * enclosing-function boundaries, and nothing richer (arrow consts, class methods,
 * other languages). Symbol resolution via AST/LSP is deferred (#290); this is
 * enough for the exact-anchor spine and its golden fixtures.
 */
export function extractSymbols(file: string, source: string): SymbolDef[] {
  const out: SymbolDef[] = [];
  source.split(/\r?\n/).forEach((line, index) => {
    const match = /^\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(
      line,
    );
    if (match) out.push({ file, line: index + 1, name: match[1]! });
  });
  return out.sort((a, b) => a.line - b.line);
}

/**
 * Normalize a document `sourceRef` to its nearest H2/H3 heading by token-Jaccard.
 * Composite refs are split on `;` and `:` and the best (fragment, heading) pair
 * wins. Returns `null` when no fragment shares a content token with any heading
 * — an unanchored ref must NOT collide with others (returning a default heading
 * would bucket every no-match node together and cause false carries).
 */
export function normalizeDocAnchor(
  ref: string | undefined,
  headings: readonly string[],
): string | null {
  if (!ref) return null;
  const headingTokens = headings.map((h) => [h, tokenize(h)] as const);
  const fragments = ref
    .split(/[;:]/)
    .map((f) => f.trim())
    .filter((f) => f.length > 0);
  const candidates = fragments.length > 0 ? fragments : [ref];

  let best: string | null = null;
  let bestScore = 0; // strict `>` from 0 means a zero-overlap ref stays null
  for (const fragment of candidates) {
    const fragmentTokens = tokenize(fragment);
    for (const [heading, tokens] of headingTokens) {
      const score = jaccard(fragmentTokens, tokens);
      if (score > bestScore) {
        bestScore = score;
        best = heading;
      }
    }
  }
  return best;
}

/**
 * Normalize a code `sourceRef` (`file:line` or `file:line-line`) to its
 * enclosing named symbol, as `"<file>:<symbol>"`. Returns `null` when the ref is
 * unparseable or the line sits above the first symbol (top-level) — a top-level
 * ref must NOT collide, same safety rationale as the doc anchor.
 */
export function normalizeCodeAnchor(
  ref: string | undefined,
  symbols: readonly SymbolDef[],
): string | null {
  if (!ref) return null;
  const lastColon = ref.lastIndexOf(":");
  if (lastColon <= 0) return null;
  const file = ref.slice(0, lastColon);
  const lineMatch = /^(\d+)/.exec(ref.slice(lastColon + 1).trim());
  if (!lineMatch) return null;
  const lineno = Number.parseInt(lineMatch[1]!, 10);

  let enclosing: string | null = null;
  for (const symbol of symbols
    .filter((s) => s.file === file)
    .sort((a, b) => a.line - b.line)) {
    if (symbol.line <= lineno) enclosing = symbol.name;
    else break;
  }
  return enclosing ? `${file}:${enclosing}` : null;
}

/** The closed source vocabulary a subject's refs are normalized against —
 * headings for a document subject, symbols for a code subject. The caller
 * extracts it from the artifact on disk so the engine stays source-free. */
export type AnchorVocab =
  | { readonly kind: "headings"; readonly headings: readonly string[] }
  | { readonly kind: "symbols"; readonly symbols: readonly SymbolDef[] };

/** Normalize a `sourceRef` against the supplied vocabulary, dispatching on its
 * kind. `null` means the ref anchored to nothing (it will not carry an id). */
export function anchorForRef(
  ref: string | undefined,
  vocab: AnchorVocab,
): string | null {
  return vocab.kind === "headings"
    ? normalizeDocAnchor(ref, vocab.headings)
    : normalizeCodeAnchor(ref, vocab.symbols);
}
