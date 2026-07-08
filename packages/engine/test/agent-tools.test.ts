import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createAgentTools,
  runRead,
  runGrep,
  runGlob,
  runGitDiff,
  runGitLog,
  screenPattern,
  ToolGuardError,
} from "../src/tools/index.js";

// The five read-only agent tools (#82). Each has a pure `run*` core exercised
// here in isolation (no agent loop — that's #83); `createAgentTools` wraps them
// as AI-SDK tools bound to one analysis root.

let root: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "snag-tools-"));
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(
    join(root, "src", "alpha.ts"),
    "export const alpha = 1;\n// TODO: tidy\nconst beta = 2;\n",
  );
  writeFileSync(join(root, "src", "gamma.ts"), "export const gamma = 3;\n");
  writeFileSync(join(root, "README.md"), "# Sample\nTODO finish docs\n");
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("runRead", () => {
  it("reads a file inside the root", () => {
    const out = runRead(root, { path: "src/gamma.ts" });
    expect(out.text).toContain("gamma = 3");
    expect(out.truncated).toBe(false);
  });

  it("line-numbers the output cat -n style (right-aligned number + tab)", () => {
    // alpha.ts has 3 lines; single-digit width, each line gets `N\t<line>`.
    const out = runRead(root, { path: "src/alpha.ts" });
    expect(out.truncated).toBe(false);
    const lines = out.text.split("\n");
    expect(lines[0]).toBe("1\texport const alpha = 1;");
    expect(lines[1]).toBe("2\t// TODO: tidy");
    expect(lines[2]).toBe("3\tconst beta = 2;");
    // A trailing newline in the source must not produce a phantom numbered line.
    expect(lines[3]).toBe("");
    expect(lines).toHaveLength(4);
  });

  it("right-aligns the gutter to the widest line number", () => {
    // 12 lines → 2-digit width; line 1's number is right-padded to width 2.
    const twelve = Array.from({ length: 12 }, (_, i) => `line ${i}`).join("\n");
    writeFileSync(join(root, "twelve.txt"), twelve);
    const out = runRead(root, { path: "twelve.txt" });
    const lines = out.text.split("\n");
    expect(lines[0]).toBe(" 1\tline 0");
    expect(lines[11]).toBe("12\tline 11");
  });

  it("rejects a path that escapes the root", () => {
    expect(() => runRead(root, { path: "../../../etc/passwd" })).toThrow(
      ToolGuardError,
    );
  });

  it("truncates an oversized file with a marker, line-numbered", () => {
    // Multi-line oversize content so the kept window is line-numbered and the
    // truncation marker still trails on its own line.
    const big = Array.from({ length: 50 }, (_, i) => `row ${i}`).join("\n");
    writeFileSync(join(root, "big.txt"), big);
    const out = runRead(root, { path: "big.txt", maxBytes: 30 });
    expect(out.truncated).toBe(true);
    // Kept text is line-numbered (gutter applied after the byte cap)...
    expect(out.text).toMatch(/^ ?1\trow 0/);
    // ...and the truncation marker still lands at the end of the string.
    expect(out.text).toMatch(/\n\.\.\. truncated, \d+ more bytes$/);
  });

  it("emits no blank line before the marker when truncation lands on a newline", () => {
    // Lines "aa\nbb\ncc\n". maxBytes=6 keeps "aa\nbb\n" (kept ends with \n);
    // without the trailing-newline strip the marker would sit after a blank line.
    writeFileSync(join(root, "boundary.txt"), "aa\nbb\ncc\n");
    const out = runRead(root, { path: "boundary.txt", maxBytes: 6 });
    expect(out.truncated).toBe(true);
    expect(out.text).not.toMatch(/\n\n\.\.\. truncated/); // no blank line
    expect(out.text).toMatch(/\n\.\.\. truncated, \d+ more bytes$/);
    // The line directly above the marker is a real numbered source line.
    const lines = out.text.split("\n");
    expect(lines.at(-2)).toMatch(/^\d+\tbb$/);
  });

  it("has no leading blank line when nothing fits under the cap", () => {
    // maxBytes=1 with a 2-byte first code point → backoff yields empty kept.
    writeFileSync(join(root, "tiny.txt"), "éaa"); // é is 2 bytes in UTF-8
    const out = runRead(root, { path: "tiny.txt", maxBytes: 1 });
    expect(out.truncated).toBe(true);
    expect(out.text.startsWith("\n")).toBe(false);
    expect(out.text).toMatch(/^\.\.\. truncated, \d+ more bytes$/);
  });

  it("reads a file far larger than the cap without buffering it whole", () => {
    // 2 MB file, 50-byte cap: the bounded read must only pull ~50 bytes and
    // still return the truncation marker with an accurate omitted count. The
    // gutter is applied AFTER the cap, so `omitted` still measures file bytes.
    const huge = "z".repeat(2 * 1024 * 1024);
    writeFileSync(join(root, "huge.txt"), huge);
    const out = runRead(root, { path: "huge.txt", maxBytes: 50 });
    expect(out.truncated).toBe(true);
    // Single (newline-free) kept line: gutter `1\t` then 50 z's.
    expect(out.text.startsWith(`1\t${"z".repeat(50)}`)).toBe(true);
    // omitted is unchanged by the gutter — derived from the real file size.
    expect(out.omitted).toBe(2 * 1024 * 1024 - 50);
    expect(out.text).toMatch(/\n\.\.\. truncated, \d+ more bytes$/);
  });
});

describe("runRead — line range (offset/limit, #278)", () => {
  // A 20-line file, each line tagged with its 1-based number so we can assert
  // the window lands on the right lines and numbers them in absolute coords.
  beforeAll(() => {
    const twenty = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n");
    writeFileSync(join(root, "ranged.txt"), `${twenty}\n`);
  });

  it("returns just the requested span, numbered in absolute coordinates", () => {
    const out = runRead(root, { path: "ranged.txt", offset: 5, limit: 3 });
    const lines = out.text.split("\n");
    expect(lines[0]).toBe("5\tline 5");
    expect(lines[1]).toBe("6\tline 6");
    expect(lines[2]).toBe("7\tline 7");
    // More content below the window → a marker telling the agent where to resume.
    expect(out.truncated).toBe(true);
    expect(out.text).toMatch(/\n\.\.\. more lines below \(continue at offset 8\)$/);
  });

  it("reads to EOF without a 'more below' marker when the window covers the tail", () => {
    const out = runRead(root, { path: "ranged.txt", offset: 18, limit: 50 });
    const lines = out.text.split("\n");
    expect(lines[0]).toBe("18\tline 18");
    expect(lines[2]).toBe("20\tline 20");
    expect(out.truncated).toBe(false);
    expect(out.text).not.toMatch(/more lines below/);
  });

  it("clamps an offset past the end of the file to a note (no error)", () => {
    const out = runRead(root, { path: "ranged.txt", offset: 999, limit: 5 });
    expect(out.truncated).toBe(false);
    expect(out.text).toBe("(offset 999 is past the end of the file: 20 lines)");
  });

  it("clamps a zero/negative offset to line 1", () => {
    const out = runRead(root, { path: "ranged.txt", offset: 0, limit: 2 });
    const lines = out.text.split("\n");
    expect(lines[0]).toBe("1\tline 1");
    expect(lines[1]).toBe("2\tline 2");
  });

  it("pages past the byte cap into the tail of an oversize file", () => {
    // 5000 lines: well past the byte cap when read whole, so the tail is a blind
    // spot without a range. A high offset must still reach it (motivation #1).
    const many = Array.from({ length: 5000 }, (_, i) => `row ${i + 1}`).join("\n");
    writeFileSync(join(root, "tall.txt"), `${many}\n`);
    // Sanity: a whole-file read truncates before the tail.
    const whole = runRead(root, { path: "tall.txt", maxBytes: 2000 });
    expect(whole.truncated).toBe(true);
    expect(whole.text).not.toContain("row 5000");
    // The ranged read reaches it.
    const out = runRead(root, { path: "tall.txt", maxBytes: 2000, offset: 4998, limit: 3 });
    const lines = out.text.split("\n");
    expect(lines[0]).toBe("4998\trow 4998");
    expect(lines[2]).toBe("5000\trow 5000");
    expect(out.truncated).toBe(false);
  });

  it("byte-caps a window of long lines and reports omitted bytes", () => {
    writeFileSync(
      join(root, "wide.txt"),
      `${"a".repeat(100)}\n${"b".repeat(100)}\n${"c".repeat(100)}\n`,
    );
    const out = runRead(root, { path: "wide.txt", maxBytes: 40, offset: 1, limit: 3 });
    expect(out.truncated).toBe(true);
    expect(out.omitted).toBeGreaterThan(0);
    expect(out.text).toMatch(/^1\ta+/);
    expect(out.text).toMatch(/\n\.\.\. truncated, \d+ more bytes$/);
  });

  it("scans multibyte content across chunk boundaries to a deep offset", () => {
    // Lines wider than one 64 KB scan chunk, with a multibyte char on each, so a
    // naive byte-split decoder would corrupt a line straddling a chunk boundary.
    const wide = Array.from({ length: 60 }, (_, i) => `héllo ${i + 1} ${"x".repeat(2000)}`);
    writeFileSync(join(root, "chunky.txt"), `${wide.join("\n")}\n`);
    const out = runRead(root, { path: "chunky.txt", offset: 40, limit: 1 });
    expect(out.text).toContain("40\théllo 40 ");
  });
});

describe("runGrep", () => {
  it("finds matching lines across files with path:line:match shape", () => {
    const out = runGrep(root, { pattern: "TODO" });
    expect(out.matchCount).toBeGreaterThanOrEqual(2);
    expect(out.text).toMatch(/alpha\.ts:2:/);
  });

  it("scopes the search to a sub-path", () => {
    const out = runGrep(root, { pattern: "gamma", path: "src" });
    expect(out.text).toContain("gamma.ts");
    expect(out.text).not.toContain("README");
  });

  it("rejects a search path that escapes the root", () => {
    expect(() => runGrep(root, { pattern: "x", path: "../.." })).toThrow(
      ToolGuardError,
    );
  });

  it("truncates a huge match set with a marker", () => {
    const out = runGrep(root, { pattern: "o", maxMatches: 1 });
    expect(out.truncated).toBe(true);
    expect(out.text).toMatch(/truncated, \d+ more/);
  });

  it("stores only maxMatches hits but reports the true overflow", () => {
    // A file with many matching lines; the stored hit lines must be bounded by
    // maxMatches while matchCount + the marker reflect the real total.
    const lines = Array.from({ length: 50 }, (_, i) => `match ${i}`).join("\n");
    writeFileSync(join(root, "many.txt"), lines);
    const out = runGrep(root, { pattern: "^match ", path: ".", maxMatches: 5 });
    const stored = out.text
      .split("\n")
      .filter((l) => /:\d+:match /.test(l));
    expect(stored.length).toBe(5); // only maxMatches lines retained
    expect(out.matchCount).toBe(50); // true total still counted
    expect(out.text).toMatch(/truncated, 45 more/); // 50 - 5
  });
});

describe("runGrep — ReDoS pre-screen (#128, best-effort)", () => {
  // Catastrophic-backtracking shapes the static screen must reject.
  const catastrophic = [
    "(a+)+$",
    "(a+)+",
    "(a*)*",
    "(a+)*",
    "(.*)+",
    "(.*){1,}",
    "(a{2,})+",
  ];
  for (const pattern of catastrophic) {
    it(`rejects catastrophic pattern ${pattern} with a readable guard message`, () => {
      const reason = screenPattern(pattern);
      expect(reason).toBeDefined();
      expect(reason).toMatch(/catastrophic-backtracking|ReDoS/);
    });
  }

  it("returns the guard message via runGrep without running the regex (fast)", () => {
    // The historical hang input: `(a+)+$` against a long all-`a` line. With the
    // screen this returns immediately instead of blocking the event loop.
    writeFileSync(join(root, "evil.txt"), `${"a".repeat(40)}!\n`);
    const start = Date.now();
    expect(() => runGrep(root, { pattern: "(a+)+$" })).toThrow(ToolGuardError);
    // Generously bounded: rejection is a single static test, not a match.
    expect(Date.now() - start).toBeLessThan(1000);
  });

  it("the grep tool surfaces the guard rejection as a tool message, not a throw", async () => {
    const tools = createAgentTools({ root });
    const execute = tools.grep.execute;
    expect(execute).toBeDefined();
    const res = await execute!(
      { pattern: "(a+)+$" },
      { toolCallId: "1", messages: [], context: undefined },
    );
    expect(String(res)).toMatch(/catastrophic-backtracking|ReDoS/);
  });

  // Representative normal patterns must pass the screen untouched.
  const normal = [
    "TODO",
    "^export const ",
    "foo|bar",
    "\\bword\\b",
    "a+",
    "a*b",
    "(foo|bar)+", // single quantifier on an alternation — linear, allowed
    "https?://[^\\s]+",
    "[A-Za-z_][A-Za-z0-9_]*",
  ];
  for (const pattern of normal) {
    it(`passes normal pattern ${pattern}`, () => {
      expect(screenPattern(pattern)).toBeUndefined();
    });
  }

  it("normal patterns still match real content after the screen", () => {
    const out = runGrep(root, { pattern: "^export const " });
    expect(out.matchCount).toBeGreaterThanOrEqual(2);
    expect(out.text).toMatch(/alpha\.ts:1:/);
  });
});

describe("runGlob", () => {
  it("lists files matching a glob, relative to the root", () => {
    const out = runGlob(root, { pattern: "src/*.ts" });
    expect(out.paths).toContain("src/alpha.ts");
    expect(out.paths).toContain("src/gamma.ts");
    expect(out.paths).not.toContain("README.md");
  });

  it("rejects a glob whose base escapes the root", () => {
    expect(() => runGlob(root, { pattern: "../*" })).toThrow(ToolGuardError);
  });

  it("returns and matches forward-slash paths (POSIX glob semantics)", () => {
    // Nested file under src/ must match a `**`-anchored pattern and the returned
    // relative paths must use `/` separators (no backslashes), so matching is
    // consistent across platforms.
    mkdirSync(join(root, "src", "nested"), { recursive: true });
    writeFileSync(join(root, "src", "nested", "deep.ts"), "export const d = 4;\n");
    const out = runGlob(root, { pattern: "src/**/*.ts" });
    expect(out.paths).toContain("src/nested/deep.ts");
    for (const p of out.paths) expect(p).not.toContain("\\");
  });
});

describe("git tools", () => {
  let repo: string;
  beforeAll(() => {
    repo = mkdtempSync(join(tmpdir(), "snag-git-"));
    // Isolate this throwaway repo from the surrounding one. Git exports GIT_DIR /
    // GIT_INDEX_FILE (etc.) to hook subprocesses (e.g. the pre-push gate); if they
    // leak in, the `git config`/`commit` calls below target the REAL repo instead
    // of `cwd` — writing a bogus "Test <t@example.com>" identity into its
    // .git/config (which then rides onto squash-merges as a Co-authored-by
    // trailer) and hijacking its HEAD/index. Strip GIT_* so git resolves the repo
    // purely from `cwd`, making the test correct regardless of how it's invoked.
    const gitEnv = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
    );
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "commit.gpgsign=false", ...args], {
        cwd: repo,
        stdio: "pipe",
        timeout: 10_000,
        env: { ...gitEnv, GIT_TERMINAL_PROMPT: "0" },
      });
    git("init", "-q");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "Test");
    writeFileSync(join(repo, "f.txt"), "one\n");
    git("add", ".");
    git("commit", "-q", "-m", "first commit");
    writeFileSync(join(repo, "f.txt"), "one\ntwo\n");
    git("add", ".");
    git("commit", "-q", "-m", "second commit");
  });
  afterAll(() => rmSync(repo, { recursive: true, force: true }));

  it("git_log lists recent commit subjects", () => {
    const out = runGitLog(repo, {});
    expect(out.text).toContain("second commit");
    expect(out.text).toContain("first commit");
  });

  it("git_diff shows changes between revisions", () => {
    const out = runGitDiff(repo, { from: "HEAD~1", to: "HEAD" });
    expect(out.text).toContain("two");
  });

  it("git_diff scopes to a confined path and rejects escapes", () => {
    expect(() => runGitDiff(repo, { path: "../escape" })).toThrow(
      ToolGuardError,
    );
  });
});

describe("createAgentTools — exactly five tools, AI-SDK shaped", () => {
  it("exposes precisely read/grep/glob/git_diff/git_log", () => {
    const tools = createAgentTools({ root });
    expect(Object.keys(tools).sort()).toEqual(
      ["git_diff", "git_log", "glob", "grep", "read"].sort(),
    );
  });

  it("each tool has a description, inputSchema and execute", () => {
    const tools = createAgentTools({ root });
    for (const t of Object.values(tools)) {
      expect(typeof t.description).toBe("string");
      expect(t.inputSchema).toBeDefined();
      expect(typeof t.execute).toBe("function");
    }
  });

  it("read tool executes and returns capped text", async () => {
    const tools = createAgentTools({ root });
    const execute = tools.read.execute;
    expect(execute).toBeDefined();
    const res = await execute!(
      { path: "src/gamma.ts" },
      { toolCallId: "1", messages: [], context: undefined },
    );
    expect(res).toContain("gamma = 3");
  });
});
