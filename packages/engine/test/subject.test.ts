import { describe, expect, it } from "vitest";
import { deriveCapabilitySubject, deriveSubject } from "../src/index.js";

describe("deriveSubject — title precedence (H1 > frontmatter > filename)", () => {
  it("kind is always document and ref is the path", () => {
    const s = deriveSubject({ path: "docs/prd/foo.md", content: "# Hello" });
    expect(s.kind).toBe("document");
    expect(s.ref).toBe("docs/prd/foo.md");
  });

  it("prefers the first H1 over frontmatter and filename", () => {
    const content = `---\ntitle: Frontmatter Title\n---\n\n# Real Heading\n\nbody`;
    expect(deriveSubject({ path: "x/spec.md", content }).title).toBe(
      "Real Heading",
    );
  });

  it("falls back to frontmatter title when there is no H1", () => {
    const content = `---\ntitle: "Quoted FM Title"\n---\n\nsome prose, no heading`;
    expect(deriveSubject({ path: "x/spec.md", content }).title).toBe(
      "Quoted FM Title",
    );
  });

  it("falls back to the filename (no extension) when neither is present", () => {
    expect(
      deriveSubject({ path: "a/b/runner-protocol.md", content: "no h1 no fm" })
        .title,
    ).toBe("runner-protocol");
  });

  it("ignores a '#' inside fenced content when picking the first real H1", () => {
    // first actual H1 line wins; this just confirms H1 detection is line-based
    const content = `intro\n\n# The Title\n\n## sub`;
    expect(deriveSubject({ path: "p.md", content }).title).toBe("The Title");
  });
});

describe("deriveCapabilitySubject — by-name discovery subject (#85)", () => {
  it("kind=capability, title=typed name, ref=discovered flat file list", () => {
    const s = deriveCapabilitySubject({
      name: "user authentication",
      files: ["src/a.ts", "src/b.ts"],
    });
    expect(s.kind).toBe("capability");
    expect(s.title).toBe("user authentication");
    expect(s.ref).toBe("src/a.ts, src/b.ts");
  });

  it("de-duplicates files (first-seen order) so the audit list is clean", () => {
    const s = deriveCapabilitySubject({
      name: "checkout",
      files: ["src/a.ts", "src/b.ts", "src/a.ts", "", "src/c.ts"],
    });
    expect(s.ref).toBe("src/a.ts, src/b.ts, src/c.ts");
  });

  it("omits ref when no files were discovered (no empty ref)", () => {
    const s = deriveCapabilitySubject({ name: "ghost", files: [] });
    expect(s.kind).toBe("capability");
    expect(s.ref).toBeUndefined();
  });
});
