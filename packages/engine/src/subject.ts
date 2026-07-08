import { basename } from "node:path";
import type { Subject } from "@snag-run/core";

// Subject derivation for the doc-intake path (cli-v1.md "Two schemas: LLM core
// vs. engine envelope"). The engine — never the LLM — derives the subject:
// kind is always `document` for CLI v1, ref is the path it was pointed at, and
// title falls back doc H1 -> frontmatter `title` -> filename.

/** Extract the first Markdown H1 (`# Title`) from the document body, if any. */
function firstH1(content: string): string | undefined {
  for (const raw of content.split(/\r?\n/)) {
    const match = /^#\s+(.+?)\s*$/.exec(raw);
    if (match) return match[1]?.trim() || undefined;
  }
  return undefined;
}

/** Extract `title:` from a leading YAML frontmatter block, if present. */
function frontmatterTitle(content: string): string | undefined {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
  if (!fm) return undefined;
  for (const raw of (fm[1] ?? "").split(/\r?\n/)) {
    const match = /^\s*title\s*:\s*(.+?)\s*$/.exec(raw);
    if (match) {
      // strip surrounding matching quotes
      const value = match[1]?.replace(/^(['"])(.*)\1$/, "$2").trim();
      if (value) return value;
    }
  }
  return undefined;
}

/** Filename without extension, the last-resort title. */
function filenameTitle(path: string): string {
  return basename(path).replace(/\.[^.]+$/, "");
}

/**
 * Derive the `failure-map/v1` subject from the document path + content.
 * Precedence for title: first H1 -> frontmatter `title` -> filename.
 */
export function deriveSubject(input: {
  path: string;
  content: string;
}): Subject {
  const title =
    firstH1(input.content) ??
    frontmatterTitle(input.content) ??
    filenameTitle(input.path);
  return { kind: "document", ref: input.path, title };
}

/**
 * Derive the subject for the code-intake path (epic #62; harness spine #80).
 * Engine-derived + deterministic, mirroring the doc path: the supplied scope is
 * existing code, so `kind` is `module`, `ref` is the path it was pointed at, and
 * `title` is the basename. When multiple paths are supplied (e.g. a gathered file
 * set), the first anchors the headline subject and `ref` records all of them.
 *
 * (The cross-cutting `capability` grain for by-name *discovery* — where part of
 * the subject is model-determined — is a later harness slice; this skeleton stays
 * on the deterministic review→`module` mapping the current schema already allows.)
 */
export function deriveCodeSubject(input: { paths: readonly string[] }): Subject {
  const [first, ...rest] = input.paths;
  // Defensive: callers pass at least one path, but never derive a subject with
  // no ref — fall back to a stable placeholder rather than emit an empty title.
  if (!first) return { kind: "module", title: "code" };
  return {
    kind: "module",
    ref: rest.length > 0 ? input.paths.join(", ") : first,
    title: basename(first),
  };
}

/**
 * Derive the subject for the by-name *capability* discovery path (#85) — the one
 * intake where part of the subject is necessarily model-determined (cli-v1.md
 * §Generation). Unlike the deterministic doc/review paths, scope is NOT supplied:
 * the agent discovers the relevant code, and that discovered set becomes `ref`.
 *
 *   - `title` = the capability name the user typed (engine-set, never the model's).
 *   - `kind`  = `capability` (the cross-cutting grain above `module`).
 *   - `ref`   = the **auditable flat file list** the agent actually read while
 *     discovering — put in `ref` precisely so a human/renderer can judge
 *     "right scope?". Flat, comma-joined; boundary grouping is future richness.
 *     Omitted when the agent surfaced no files (rather than an empty/`""` ref).
 *
 * Discovered paths are de-duplicated (the agent may read the same file twice) and
 * order-preserved (first-seen wins) so the list reads as the exploration order.
 */
export function deriveCapabilitySubject(input: {
  name: string;
  files: readonly string[];
}): Subject {
  const seen = new Set<string>();
  const files: string[] = [];
  for (const f of input.files) {
    if (f && !seen.has(f)) {
      seen.add(f);
      files.push(f);
    }
  }
  return {
    kind: "capability",
    title: input.name,
    ...(files.length > 0 ? { ref: files.join(", ") } : {}),
  };
}
