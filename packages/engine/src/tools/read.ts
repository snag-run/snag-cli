import { readFileSync, openSync, fstatSync, readSync, closeSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { z } from "zod";
import { tool, type Tool } from "ai";
import {
  capBytes,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  type CappedResult,
} from "./caps.js";
import { confinePath, ToolGuardError } from "./root-confine.js";

// `read` — return the (root-confined, byte-capped) contents of one file. The
// thinnest of the five tools: no globbing, no recursion — the agent names a
// single path. Read-only, no-execution floor. An optional line range
// (`offset`/`limit`) lets the agent read just a span — cheaper, and the only
// way to page past the byte cap into the tail of an oversize file (#278).

export interface ReadArgs {
  path: string;
  maxBytes?: number;
  /** 1-based line to start from (inclusive). Clamped to >= 1. */
  offset?: number;
  /** Max lines to return from `offset`. Clamped to >= 1. */
  limit?: number;
}

/** Prefix each line of `text` with a right-aligned line number and a tab
 * (`cat -n`-style) so the model has concrete `file:line` anchors to cite in a
 * node's `sourceRef`. Numbering starts at `startLine` (1 for a whole-file read,
 * the window's first line for a ranged read) so a span's numbers stay in the
 * file's absolute coordinate space. Applied to the kept text *after* byte
 * capping, so the gutter never enters the cap/omitted accounting. A trailing
 * newline is preserved (no phantom numbered empty line) and the gutter width is
 * sized to the largest line number shown. */
function numberLines(text: string, startLine = 1): string {
  if (text === "") return "";
  // Split off a single trailing newline so we don't number a phantom final line.
  const hasTrailingNewline = text.endsWith("\n");
  const body = hasTrailingNewline ? text.slice(0, -1) : text;
  const lines = body.split("\n");
  const width = String(startLine + lines.length - 1).length;
  const numbered = lines
    .map((line, i) => `${String(startLine + i).padStart(width)}\t${line}`)
    .join("\n");
  return hasTrailingNewline ? `${numbered}\n` : numbered;
}

/** Trim `text` to at most `maxBytes` UTF-8 bytes on a code-point boundary, like
 * {@link capBytes} but WITHOUT the marker — so a ranged read can number lines
 * then append its own marker (the gutter must stay out of the byte budget, and
 * a numbered marker line would be mistaken for source). */
function clampToBytes(text: string, maxBytes: number): { kept: string; omitted: number } {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return { kept: text, omitted: 0 };
  let end = maxBytes;
  while (end > 0 && (buf[end] ?? 0) >= 0x80 && (buf[end] ?? 0) < 0xc0) end--;
  return { kept: buf.subarray(0, end).toString("utf8"), omitted: buf.length - end };
}

const SCAN_CHUNK = 64 * 1024;

interface LineWindow {
  /** Kept lines in order, trailing newlines stripped. */
  lines: string[];
  /** Did the last kept line end with a newline in the file? */
  lastHasNewline: boolean;
  /** Does any content (a further line or a final partial line) follow the window? */
  moreAfter: boolean;
  /** Total line count, known only when the scan reached EOF inside the window
   * (so the caller can report an out-of-range `offset`); null otherwise. */
  totalLines: number | null;
}

/** Bounded line-window read: scan `fd` from the start in fixed chunks — never
 * buffering more than one chunk, the cross-chunk UTF-8 remainder, and the
 * requested window — and collect the 1-based line range [offset, offset+limit).
 * Stops as soon as the window is filled, the byte budget (`maxBytes`) is reached,
 * or one line past the window is seen, so a huge file is never read whole even
 * for a deep offset. Lets fs errors propagate. */
function readLineWindow(fd: number, offset: number, limit: number, maxBytes: number): LineWindow {
  const windowEnd = offset + limit - 1; // last line number we want (inclusive)
  const buf = Buffer.allocUnsafe(SCAN_CHUNK);
  const decoder = new StringDecoder("utf8");
  const lines: string[] = [];
  let filePos = 0;
  let pending = "";
  let lineNo = 0;
  let collectedBytes = 0;
  let lastHasNewline = true;
  let moreAfter = false;

  // Account one complete-or-final line; return true when scanning should stop.
  const take = (line: string, hadNewline: boolean): boolean => {
    lineNo++;
    if (lineNo > windowEnd) {
      moreAfter = true; // a line beyond the window exists
      return true;
    }
    if (lineNo >= offset) {
      lines.push(line);
      lastHasNewline = hadNewline;
      collectedBytes += Buffer.byteLength(line, "utf8") + (hadNewline ? 1 : 0);
      if (collectedBytes >= maxBytes) {
        moreAfter = true; // byte budget reached before the line limit
        return true;
      }
    }
    return false;
  };

  outer: for (;;) {
    const n = readSync(fd, buf, 0, SCAN_CHUNK, filePos);
    if (n === 0) break; // EOF
    filePos += n;
    pending += decoder.write(buf.subarray(0, n));
    let nl = pending.indexOf("\n");
    while (nl !== -1) {
      const line = pending.slice(0, nl);
      pending = pending.slice(nl + 1);
      if (take(line, true)) break outer;
      nl = pending.indexOf("\n");
    }
  }
  // Reached EOF without exceeding the window: flush any buffered partial UTF-8
  // sequence and account a final line that has no trailing newline.
  if (!moreAfter) {
    pending += decoder.end();
    if (pending !== "") take(pending, false);
  }

  return { lines, lastHasNewline, moreAfter, totalLines: moreAfter ? null : lineNo };
}

/** Read the 1-based line range [offset, offset+limit) of the file at `abs`,
 * numbered in the file's absolute coordinate space and byte-capped to `maxBytes`.
 * Out-of-range/oversized requests clamp rather than error. */
function readRange(
  abs: string,
  maxBytes: number,
  rawOffset: number | undefined,
  rawLimit: number | undefined,
): CappedResult {
  const offset = Math.max(1, Math.floor(rawOffset ?? 1));
  const limit = Math.max(1, Math.floor(rawLimit ?? DEFAULT_MAX_LINES));

  const fd = openSync(abs, "r");
  let win: LineWindow;
  try {
    win = readLineWindow(fd, offset, limit, maxBytes);
  } finally {
    closeSync(fd);
  }

  if (win.lines.length === 0) {
    // `offset` is past the end of the file (or the file is empty): clamp to a
    // note rather than erroring, so the agent learns the file's real extent.
    const total = win.totalLines ?? 0;
    return {
      text: `(offset ${offset} is past the end of the file: ${total} line${total === 1 ? "" : "s"})`,
      truncated: false,
      omitted: 0,
    };
  }

  const body = win.lines.join("\n") + (win.lastHasNewline ? "\n" : "");
  const { kept, omitted } = clampToBytes(body, maxBytes);
  const numbered = numberLines(kept, offset).replace(/\n$/, "");

  if (omitted > 0) {
    // The window's content overran the byte cap: marker on its own line so it is
    // never mistaken for source (no leading blank line when nothing was kept).
    const marker = `... truncated, ${omitted} more bytes`;
    return { text: numbered === "" ? marker : `${numbered}\n${marker}`, truncated: true, omitted };
  }
  if (win.moreAfter) {
    // Hit the line limit with content still below: tell the agent where to resume.
    const next = offset + win.lines.length;
    return {
      text: `${numbered}\n... more lines below (continue at offset ${next})`,
      truncated: true,
      omitted: 0,
    };
  }
  // Window reached EOF: restore the source's trailing newline shape.
  return { text: win.lastHasNewline ? `${numbered}\n` : numbered, truncated: false, omitted: 0 };
}

/** Pure core: confine the path, then either read the whole file (bounded by the
 * byte cap so a huge file can't spike memory) or, when `offset`/`limit` is given,
 * read just that line range. Throws {@link ToolGuardError} on escape; lets fs
 * errors propagate. The line-number gutter is applied AFTER capping so the byte
 * cap and `omitted` count still measure the underlying file bytes. */
export function runRead(root: string, args: ReadArgs): CappedResult {
  const abs = confinePath(root, args.path);
  const maxBytes = args.maxBytes ?? DEFAULT_MAX_BYTES;

  if (args.offset !== undefined || args.limit !== undefined) {
    return readRange(abs, maxBytes, args.offset, args.limit);
  }

  const fd = openSync(abs, "r");
  try {
    const size = fstatSync(fd).size;
    if (size <= maxBytes) {
      // Fits under the cap: read it whole. (readFileSync on an fd reads from the
      // current position — 0 here — and does not close the fd; finally does.)
      const capped = capBytes(readFileSync(fd, "utf8"), maxBytes);
      return { ...capped, text: numberLines(capped.text) };
    }
    // Oversize: read only up to the cap plus a small margin (one max-width UTF-8
    // code point) so the boundary backoff has the trailing bytes it needs —
    // never the whole file. Trim to a valid UTF-8 boundary at/under the cap.
    const margin = 4;
    const buf = Buffer.allocUnsafe(maxBytes + margin);
    const read = readSync(fd, buf, 0, buf.length, 0);
    let end = Math.min(maxBytes, read);
    while (end > 0 && (buf[end] ?? 0) >= 0x80 && (buf[end] ?? 0) < 0xc0) end--;
    const kept = buf.subarray(0, end).toString("utf8");
    // True omitted is derived from the real file size, not the bounded window.
    const omitted = size - end;
    // Number the kept text, then append the truncation marker on its own line so
    // the marker is never mistaken for source and the gutter stays off the cap.
    // Strip a single trailing newline first so a truncation landing exactly on a
    // newline boundary (or empty kept) does not leave a blank line before the
    // marker — the marker always sits directly under the last numbered line.
    const numbered = numberLines(kept).replace(/\n$/, "");
    const marker = `... truncated, ${omitted} more bytes`;
    return {
      // No leading newline when nothing was kept (degenerate: first code point
      // already exceeds the cap) so the marker isn't preceded by a blank line.
      text: numbered === "" ? marker : `${numbered}\n${marker}`,
      truncated: true,
      omitted,
    };
  } finally {
    closeSync(fd);
  }
}

const readSchema = z.object({
  path: z
    .string()
    .describe("File path relative to the analysis root (root-confined)."),
  offset: z
    .number()
    .int()
    .optional()
    .describe(
      "Optional 1-based line to start at (the line numbers in the output are the coordinates). Omit to start at the top. Page past the size cap into the rest of a big file by reading from a later offset; out-of-range values clamp.",
    ),
  limit: z
    .number()
    .int()
    .optional()
    .describe(
      "Optional max number of lines to return from `offset`. Omit to read to the size cap. Use a small range to read just the relevant span and keep the result cheap.",
    ),
});

/** AI-SDK `read` tool bound to `root`. Returns the file text — each line
 * prefixed with its 1-based line number (`cat -n`-style) so the model can cite
 * `file:line` — optionally just the `offset`/`limit` line span, truncated with a
 * marker if oversized, or a guard message if the path escapes the root. */
export function createReadTool(root: string): Tool {
  return tool({
    description:
      "Read a single text file inside the analysis root. Returns its contents with each line prefixed by its line number (cite as 'file:line'), truncated with a 'truncated, N more bytes' marker if large. Optionally pass `offset`/`limit` (line-based) to read just a span — cheaper, and the way to page past the size cap into the rest of a big file. Read-only.",
    inputSchema: readSchema,
    execute: ({ path, offset, limit }) => {
      try {
        return runRead(root, { path, offset, limit }).text;
      } catch (err) {
        if (err instanceof ToolGuardError) return err.message;
        throw err;
      }
    },
  });
}
