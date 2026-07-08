// Code-intake EMIT prompt — the agentic code path's structured-emit framing
// (epic #62; harness spine #80). The agentic path is a *front-end* to the
// existing engine, not a fork: its gather stage (read/grep/glob over the repo)
// hands the model a bundle of *gathered code context* rather than a single spec
// document, then this prompt drives the SAME single-pass FMEA emit the spec path
// uses (`generateObject` over the tight `{ nodes, edges }` generation surface).
//
// It deliberately reuses the shared FMEA framing + the #52 reviewWouldMiss
// discipline verbatim via `buildGenerateSystemPrompt`, prefixing a short preamble
// that reframes the input as gathered code rather than a written spec. It builds
// the framing with sourceRef policy "required" (#272) so the field list itself
// demands a citation — the doc path builds the same framing with "optional".
// `promptVersion` is namespaced (CODE_EMIT_PROMPT_VERSION) so code-intake maps are
// distinguishable from doc-path maps in `meta` — both are versioned independently
// of engineVersion.

import { buildGenerateSystemPrompt } from "../prompt.js";

/** The version tag stamped into `meta.promptVersion` for code-intake maps — the
 * SINGLE source of truth for this literal (comments elsewhere reference the
 * constant by name, never re-quote its value, so a bump is a one-line change).
 * Namespaced so code-intake maps are distinguishable from doc-path maps in
 * provenance, even when the FMEA framing is shared. Inherits the shared prompt's
 * untrusted-input guardrail (#161) via buildGenerateSystemPrompt.
 *
 * v4 (#272): the emit-prompt TEXT is byte-identical to v3, but the code-intake
 * generation SCHEMA now REQUIRES `sourceRef` on failure nodes
 * (`generationSchemaCode`) — v3's prose-only "MUST cite" produced 0 citations
 * because the field was optional. Bumped so before/after maps of the same fixture
 * are distinguishable in `meta` (the change is in the structured-output surface,
 * the closest provenance stamp to it). */
export const CODE_EMIT_PROMPT_VERSION = "code-v4" as const;

/** Preamble that reframes the model's input as gathered code context (the output
 * of the harness's read/grep/glob exploration) rather than a self-contained spec
 * document, before handing off to the shared FMEA framing. */
const CODE_CONTEXT_PREAMBLE =
  `Your input is gathered code context — source the harness read from the repository ` +
  `(whole files and/or excerpts), not a written spec. Treat the code as the artifact ` +
  `as built: map what the code actually does, never propose redesigns. The FMEA process ` +
  `is identical to a spec — the happy path is the code's intended flow. ` +
  `The context carries file:line citations (the read tool numbers every line; grep ` +
  `returns path:line). EVERY failure node MUST set its sourceRef to the most specific ` +
  `"file:line" that produces the failure — the file path exactly as given to you and the ` +
  `line the failure lives on (e.g. "worktree.go:110"). Cite the exact line you read; never ` +
  `guess or invent one, and do not assert a failure in code you did not read. A failure ` +
  `with no single clean line cites its most representative line. For flow (non-failure) ` +
  `nodes, set sourceRef to the grounding file:line when one applies.`;

/**
 * The code-intake emit system prompt: the code-context preamble followed by the
 * shared v1 FMEA framing. Single-pass `generateObject` over the gathered context,
 * emitting only the `{ nodes, edges }` generation surface.
 */
export const CODE_EMIT_SYSTEM_PROMPT_V1 = `${CODE_CONTEXT_PREAMBLE}\n\n${buildGenerateSystemPrompt(
  "required",
)}`;

/** Build the user message that hands the gathered code context to the model. */
export function buildCodeEmitUserPrompt(input: {
  title: string;
  ref?: string;
  content: string;
}): string {
  const header = input.ref
    ? `Subject: ${input.title} (${input.ref})`
    : `Subject: ${input.title}`;
  return `${header}\n\n---\n\n${input.content}`;
}
