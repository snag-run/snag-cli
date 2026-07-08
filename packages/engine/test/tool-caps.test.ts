import { describe, expect, it } from "vitest";
import { capLines, capBytes } from "../src/tools/index.js";

// Result caps are the second load-bearing guardrail (#82): a huge file or a
// 10k-line grep is truncated with a clear "truncated, N more" marker so one fat
// tool result can't blow the agent's context window.

describe("capLines", () => {
  it("returns short input unchanged and not truncated", () => {
    const out = capLines(["a", "b", "c"], 10);
    expect(out.truncated).toBe(false);
    expect(out.text).toBe("a\nb\nc");
  });

  it("truncates an oversized list and appends a 'truncated, N more' marker", () => {
    const lines = Array.from({ length: 100 }, (_, i) => `line${i}`);
    const out = capLines(lines, 10);
    expect(out.truncated).toBe(true);
    expect(out.omitted).toBe(90);
    expect(out.text).toContain("line0");
    expect(out.text).toContain("line9");
    expect(out.text).not.toContain("line10\n");
    expect(out.text).toMatch(/\.\.\. truncated, 90 more lines?$/);
  });

  it("keeps exactly the cap when input equals the cap", () => {
    const lines = Array.from({ length: 10 }, (_, i) => `${i}`);
    const out = capLines(lines, 10);
    expect(out.truncated).toBe(false);
    expect(out.omitted).toBe(0);
  });
});

describe("capBytes", () => {
  it("returns short input unchanged and not truncated", () => {
    const out = capBytes("hello", 100);
    expect(out.truncated).toBe(false);
    expect(out.text).toBe("hello");
  });

  it("truncates an oversized string and appends a byte-count marker", () => {
    const big = "x".repeat(1000);
    const out = capBytes(big, 100);
    expect(out.truncated).toBe(true);
    expect(out.omitted).toBe(900);
    expect(out.text.startsWith("x".repeat(100))).toBe(true);
    expect(out.text).toMatch(/\.\.\. truncated, 900 more bytes$/);
  });

  it("backs off a multibyte char split at the cap (no U+FFFD)", () => {
    // "aa😀" => 2 ASCII bytes + a 4-byte emoji. Cap at 4 lands mid-emoji; the
    // boundary backoff must drop the whole emoji rather than emit a replacement.
    const out = capBytes("aa😀", 4);
    expect(out.truncated).toBe(true);
    expect(out.text).not.toContain("�");
    expect(out.text.startsWith("aa...")).toBe(true);
  });
});
