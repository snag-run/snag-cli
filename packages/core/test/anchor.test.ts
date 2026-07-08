import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  anchorForRef,
  extractHeadings,
  extractSymbols,
  jaccard,
  normalizeCodeAnchor,
  normalizeDocAnchor,
  tokenize,
} from "../src/index.js";

const fixture = (name: string): string =>
  readFileSync(fileURLToPath(new URL(`./fixtures/reconcile/${name}`, import.meta.url)), "utf8");

// ---------------------------------------------------------------------------
// tokenize / jaccard
// ---------------------------------------------------------------------------

describe("tokenize", () => {
  it("lowercases, drops stopwords, and keeps content words", () => {
    expect([...tokenize("The Generation of a Map")].sort()).toEqual(["generation", "map"]);
  });

  it("drops single-character tokens and punctuation", () => {
    expect([...tokenize("§Generation — a strict run")].sort()).toEqual([
      "generation",
      "run",
      "strict",
    ]);
  });
});

describe("jaccard", () => {
  it("is 1 for identical sets and 0 for disjoint", () => {
    expect(jaccard(tokenize("intake guards"), tokenize("guards intake"))).toBe(1);
    expect(jaccard(tokenize("intake"), tokenize("rendering"))).toBe(0);
  });

  it("is 0 when either set is empty", () => {
    expect(jaccard(new Set(), tokenize("anything"))).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// extractHeadings
// ---------------------------------------------------------------------------

describe("extractHeadings", () => {
  it("pulls H2/H3 text and strips parentheticals and backticks", () => {
    expect(extractHeadings(fixture("doc-source.md"))).toEqual([
      "Intake guards",
      "Generation",
      "Rendering",
      "Persistence",
    ]);
  });

  it("ignores the H1 title", () => {
    expect(extractHeadings("# Title\n## Real heading")).toEqual(["Real heading"]);
  });
});

// ---------------------------------------------------------------------------
// extractSymbols
// ---------------------------------------------------------------------------

describe("extractSymbols", () => {
  it("finds named function declarations with their start lines", () => {
    expect(extractSymbols("code-source.ts", fixture("code-source.ts"))).toEqual([
      { file: "code-source.ts", line: 3, name: "gather" },
      { file: "code-source.ts", line: 7, name: "emit" },
      { file: "code-source.ts", line: 11, name: "persist" },
    ]);
  });
});

// ---------------------------------------------------------------------------
// normalizeDocAnchor
// ---------------------------------------------------------------------------

describe("normalizeDocAnchor", () => {
  const headings = ["Intake guards", "Generation", "Rendering", "Persistence"];

  it("maps a reworded ref to its nearest heading", () => {
    expect(normalizeDocAnchor("§Generation — strict structured output", headings)).toBe(
      "Generation",
    );
  });

  it("splits a composite ref on ';' and ':' and takes the best fragment", () => {
    expect(normalizeDocAnchor("Intake guards: oversize document", headings)).toBe(
      "Intake guards",
    );
  });

  it("returns null when no fragment shares a content token (no false bucket)", () => {
    expect(normalizeDocAnchor("totally unrelated citation", headings)).toBeNull();
  });

  it("returns null for an undefined ref", () => {
    expect(normalizeDocAnchor(undefined, headings)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// normalizeCodeAnchor
// ---------------------------------------------------------------------------

describe("normalizeCodeAnchor", () => {
  const symbols = extractSymbols("code-source.ts", fixture("code-source.ts"));

  it("resolves a file:line ref to its enclosing symbol", () => {
    expect(normalizeCodeAnchor("code-source.ts:5", symbols)).toBe("code-source.ts:gather");
    expect(normalizeCodeAnchor("code-source.ts:12", symbols)).toBe("code-source.ts:persist");
  });

  it("handles a line-range ref by its start line", () => {
    expect(normalizeCodeAnchor("code-source.ts:7-9", symbols)).toBe("code-source.ts:emit");
  });

  it("returns null for a line above the first symbol (top-level)", () => {
    expect(normalizeCodeAnchor("code-source.ts:1", symbols)).toBeNull();
  });

  it("returns null for an unparseable ref", () => {
    expect(normalizeCodeAnchor("code-source.ts", symbols)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// anchorForRef — dispatch
// ---------------------------------------------------------------------------

describe("anchorForRef", () => {
  it("dispatches to the doc normalizer for a headings vocab", () => {
    expect(
      anchorForRef("Rendering", { kind: "headings", headings: ["Rendering"] }),
    ).toBe("Rendering");
  });

  it("dispatches to the code normalizer for a symbols vocab", () => {
    expect(
      anchorForRef("a.ts:9", {
        kind: "symbols",
        symbols: [{ file: "a.ts", line: 1, name: "foo" }],
      }),
    ).toBe("a.ts:foo");
  });
});
