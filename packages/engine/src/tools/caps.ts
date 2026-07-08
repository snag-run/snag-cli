// Result caps — the second load-bearing correctness guardrail for the read-only
// agent tools (#82 / cli-v1.md tool contract). A huge file or a 10k-line grep
// is truncated with a clear "truncated, N more" marker so a single fat tool
// result cannot blow the agent's context window. Pure + unit-testable.

/** Outcome of a cap: the (possibly truncated) text, whether truncation
 * happened, and how many units (lines or bytes) were omitted. */
export interface CappedResult {
  text: string;
  truncated: boolean;
  omitted: number;
}

/** Default per-tool caps. Generous enough for real introspection, small enough
 * that one result cannot dominate the context window. */
export const DEFAULT_MAX_LINES = 2_000;
export const DEFAULT_MAX_BYTES = 200_000;

/**
 * Keep at most `maxLines` lines, joining with `\n`. If more were supplied,
 * append a `... truncated, N more line(s)` marker on its own line.
 */
export function capLines(lines: readonly string[], maxLines: number): CappedResult {
  if (lines.length <= maxLines) {
    return { text: lines.join("\n"), truncated: false, omitted: 0 };
  }
  const omitted = lines.length - maxLines;
  const kept = lines.slice(0, maxLines).join("\n");
  const noun = omitted === 1 ? "line" : "lines";
  return {
    text: `${kept}\n... truncated, ${omitted} more ${noun}`,
    truncated: true,
    omitted,
  };
}

/**
 * Keep at most `maxBytes` UTF-8 bytes of `text`. If longer, append a
 * `... truncated, N more bytes` marker. The cut is backed off to a valid UTF-8
 * code-point boundary so a multi-byte character split at the cap is dropped
 * cleanly rather than decoded as a U+FFFD replacement character.
 */
export function capBytes(text: string, maxBytes: number): CappedResult {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) {
    return { text, truncated: false, omitted: 0 };
  }
  // Back off the cut point so it never lands inside a multi-byte sequence:
  // UTF-8 continuation bytes match 0b10xxxxxx (0x80-0xBF). Trim them, plus the
  // lead byte they belong to, so the kept slice ends on a complete code point.
  let end = maxBytes;
  while (end > 0 && (buf[end] ?? 0) >= 0x80 && (buf[end] ?? 0) < 0xc0) {
    end--;
  }
  const omitted = buf.length - end;
  const kept = buf.subarray(0, end).toString("utf8");
  return {
    text: `${kept}... truncated, ${omitted} more bytes`,
    truncated: true,
    omitted,
  };
}
