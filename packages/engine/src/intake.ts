// Intake guards (#58) — pre-LLM checks on the raw document, so bad input fails
// (or warns) clearly *before* a wasted model call rather than silently producing
// a garbage or truncated map. Both guards are cheap, dependency-light heuristics
// (no encoding-detection or tokenizer deps) and reuse the existing
// GenerateError + onWarn patterns. They cover two failure modes the GENERATE map
// itself flags as reviewWouldMiss=true: f_wrong_encoding and f_doc_too_large.

import type { LintWarning } from "@snag-run/core";

/**
 * Decode a freshly-read file buffer to a UTF-8 string, rejecting binary /
 * non-UTF-8 input. Pure heuristic — no dependency. Returns the decoded text so
 * the caller never re-reads the file.
 *
 * `throwBinary` is injected so the caller owns the error type/wording (it throws
 * a `GenerateError` naming the file); this keeps `intake` free of an engine-error
 * import cycle and stays testable in isolation.
 */
export function decodeTextOrThrow(
  bytes: Buffer,
  throwBinary: (reason: string) => never,
): string {
  // A NUL byte is the cheapest, highest-signal "this is binary" tell: it never
  // appears in real UTF-8 text but is pervasive in compiled artifacts, images,
  // and UTF-16/UTF-32 (which `readFile(..,"utf8")` would mangle).
  if (bytes.includes(0x00)) {
    throwBinary("it contains NUL bytes (looks binary / non-UTF-8)");
  }

  // Sniff a few well-known binary magic numbers up front: these decode to
  // plausible-looking-but-garbled text with no NUL bytes, so the count check
  // below could miss a short header. Cheap and high-confidence.
  if (hasBinarySignature(bytes)) {
    throwBinary("it begins with a known binary file signature");
  }

  // Decode and look at the replacement-char (U+FFFD) rate. Node inserts U+FFFD
  // for each byte sequence that is not valid UTF-8, so a high proportion means
  // the bytes were some other encoding (Latin-1, UTF-16 without NULs, …) being
  // force-decoded into mojibake. A tiny rate can be legitimate (a doc that
  // literally contains the replacement glyph), so we threshold rather than
  // reject on first sight.
  const text = bytes.toString("utf8");
  if (text.length > 0) {
    let replacements = 0;
    for (const ch of text) if (ch === "�") replacements++;
    if (replacements / text.length > MAX_REPLACEMENT_RATIO) {
      throwBinary(
        "too much of it is undecodable as UTF-8 (looks like a different encoding)",
      );
    }
  }

  return text;
}

/**
 * The replacement-char ratio above which the input is treated as non-UTF-8.
 * 10% is well clear of any legitimate prose (which is ~0%) yet trips reliably on
 * mojibake from a wrong-encoding decode, where a large share of bytes fail.
 */
export const MAX_REPLACEMENT_RATIO = 0.1;

/** Magic-number prefixes for common binary formats fed to `snag map` by mistake
 * (PDFs, images, zips/office docs, gzip, ELF, class files). Bytes, not strings,
 * to avoid charset surprises. */
const BINARY_SIGNATURES: readonly (readonly number[])[] = [
  [0x25, 0x50, 0x44, 0x46], // %PDF — PDF
  [0x89, 0x50, 0x4e, 0x47], // .PNG
  [0xff, 0xd8, 0xff], // JPEG
  [0x47, 0x49, 0x46, 0x38], // GIF8
  [0x50, 0x4b, 0x03, 0x04], // PK.. — zip / docx / xlsx / pptx / jar
  [0x1f, 0x8b], // gzip
  [0x7f, 0x45, 0x4c, 0x46], // .ELF
  [0xca, 0xfe, 0xba, 0xbe], // Java class
];

/** True when the buffer opens with a known binary magic-number prefix
 * ({@link BINARY_SIGNATURES}) — a fast reject before the byte-level heuristics. */
function hasBinarySignature(bytes: Buffer): boolean {
  return BINARY_SIGNATURES.some(
    (sig) => bytes.length >= sig.length && sig.every((b, i) => bytes[i] === b),
  );
}

/**
 * Conservative byte threshold above which a document is *warned* (not rejected)
 * as large enough to risk silent context-window truncation. Rationale: at the
 * common ~4-bytes-per-token rule of thumb, 600 KB ≈ 150K tokens, brushing the
 * smaller end of current model context windows once the system prompt + schema
 * are added. Deliberately a single cheap proxy — no tokenizer dependency — and
 * intentionally generous so the warning means "worth checking", not "always on".
 */
export const OVERSIZE_DOC_BYTES = 600_000;

/** Approximate bytes-per-token used only to phrase the soft warning's estimate;
 * not a budget or a hard limit. */
const APPROX_BYTES_PER_TOKEN = 4;

/**
 * Which intake path the oversize warning is phrased for. The doc path ("spec")
 * is the default so existing callers keep their wording; the code path ("code")
 * swaps the noun + remediation so a source-file warning reads naturally.
 */
export type OversizeKind = "spec" | "code";

const OVERSIZE_PHRASING: Record<
  OversizeKind,
  { noun: string; remediation: string }
> = {
  spec: {
    noun: "the document",
    remediation: "Consider splitting it into smaller specs.",
  },
  code: {
    noun: "the supplied code",
    remediation: "Consider mapping fewer files at a time.",
  },
};

/**
 * Return a soft `oversize-document` warning when `byteLength` crosses
 * {@link OVERSIZE_DOC_BYTES}, else `undefined`. Non-fatal: the caller emits this
 * via `onWarn` and proceeds with generation.
 *
 * `kind` tunes the noun + remediation so the message reads naturally for the doc
 * path (default `"spec"`) or the code path (`"code"`); the byte/token threshold
 * content is identical for both.
 */
export function oversizeWarning(
  byteLength: number,
  kind: OversizeKind = "spec",
): LintWarning | undefined {
  if (byteLength <= OVERSIZE_DOC_BYTES) return undefined;
  const approxTokens = Math.round(byteLength / APPROX_BYTES_PER_TOKEN);
  const { noun, remediation } = OVERSIZE_PHRASING[kind];
  return {
    code: "oversize-document",
    message:
      `${noun} is large (${byteLength} bytes, ~${approxTokens} tokens) and ` +
      `may exceed the model context window — the map could miss whole sections. ` +
      `${remediation}`,
  };
}
