import { createHash } from "node:crypto";
import type { FailureNode } from "@snag-run/core";

/**
 * Normalize a semantic text field for fingerprinting: trim leading/trailing
 * whitespace, collapse internal runs of whitespace to a single space, and
 * lowercase. Cosmetic differences (extra spaces, mixed case) are invisible to
 * the fingerprint.
 */
export function normalizeField(value: string): string {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

/**
 * Compute the stable identity fingerprint for a failure node (ADR 0002 seam,
 * #78). Pure and deterministic: same semantic content → identical output.
 *
 * Input fields: `class`, `trigger`, `manifestation` — the semantic core that
 * identifies a failure mode across regenerations. `id` and `label` are
 * explicitly excluded (they are LLM-minted and unstable).
 *
 * Algorithm: SHA-256 over a newline-separated key=value string of normalized
 * fields, truncated to 16 hex chars (64-bit prefix — collision-safe at any
 * realistic map size).
 */
export function computeFingerprint(
  node: Pick<FailureNode, "class" | "trigger" | "manifestation">,
): string {
  const payload = [
    `class=${normalizeField(node.class)}`,
    `trigger=${normalizeField(node.trigger)}`,
    `manifestation=${normalizeField(node.manifestation)}`,
  ].join("\n");

  return createHash("sha256").update(payload, "utf8").digest("hex").slice(0, 16);
}
