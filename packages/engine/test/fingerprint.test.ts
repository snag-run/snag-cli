import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  assembleDocument,
  computeFingerprint,
  normalizeField,
} from "../src/index.js";
import type { Meta } from "@snag-run/core";

// ---------------------------------------------------------------------------
// normalizeField
// ---------------------------------------------------------------------------

describe("normalizeField", () => {
  it("lowercases the input", () => {
    expect(normalizeField("Hello World")).toBe("hello world");
  });

  it("trims leading and trailing whitespace", () => {
    expect(normalizeField("  hello  ")).toBe("hello");
  });

  it("collapses internal whitespace runs to a single space", () => {
    expect(normalizeField("hello   world")).toBe("hello world");
  });

  it("is idempotent on already-normalized input", () => {
    const s = "already normalized";
    expect(normalizeField(s)).toBe(s);
  });
});

// ---------------------------------------------------------------------------
// computeFingerprint — determinism
// ---------------------------------------------------------------------------

const baseNode = {
  class: "input",
  trigger: "User passes bad data",
  manifestation: "Crash at parse time",
};

describe("computeFingerprint — determinism", () => {
  it("returns the same value for identical inputs called twice", () => {
    expect(computeFingerprint(baseNode)).toBe(computeFingerprint(baseNode));
  });

  it("returns a hex string of length 16 (64-bit SHA-256 prefix)", () => {
    const fp = computeFingerprint(baseNode);
    expect(fp).toMatch(/^[0-9a-f]{16}$/);
  });
});

// ---------------------------------------------------------------------------
// computeFingerprint — semantic vs. cosmetic fields
// ---------------------------------------------------------------------------

describe("computeFingerprint — derived from semantics, not id/label", () => {
  it("changing only id/label does NOT change the fingerprint", () => {
    // Two nodes that share class/trigger/manifestation but differ in the
    // cosmetic id/label fields. computeFingerprint only reads the semantic
    // fields (Pick<FailureNode, 'class' | 'trigger' | 'manifestation'>), so
    // the extra fields are ignored and the fingerprints must match.
    const a = { ...baseNode, id: "f_a", label: "Alpha" };
    const b = { ...baseNode, id: "f_b", label: "Beta" };
    expect(computeFingerprint(a)).toBe(computeFingerprint(b));
  });

  it("changing class DOES change the fingerprint", () => {
    const fp1 = computeFingerprint(baseNode);
    const fp2 = computeFingerprint({ ...baseNode, class: "network" });
    expect(fp1).not.toBe(fp2);
  });

  it("changing trigger DOES change the fingerprint", () => {
    const fp1 = computeFingerprint(baseNode);
    const fp2 = computeFingerprint({ ...baseNode, trigger: "Different trigger" });
    expect(fp1).not.toBe(fp2);
  });

  it("changing manifestation DOES change the fingerprint", () => {
    const fp1 = computeFingerprint(baseNode);
    const fp2 = computeFingerprint({ ...baseNode, manifestation: "Silent corruption" });
    expect(fp1).not.toBe(fp2);
  });
});

// ---------------------------------------------------------------------------
// computeFingerprint — whitespace/case normalization
// ---------------------------------------------------------------------------

describe("computeFingerprint — whitespace and case normalization", () => {
  it("extra leading/trailing whitespace does not change the fingerprint", () => {
    const fp1 = computeFingerprint(baseNode);
    const fp2 = computeFingerprint({
      class: "  input  ",
      trigger: "  User passes bad data  ",
      manifestation: "  Crash at parse time  ",
    });
    expect(fp1).toBe(fp2);
  });

  it("internal whitespace collapse does not change the fingerprint", () => {
    const fp1 = computeFingerprint(baseNode);
    const fp2 = computeFingerprint({
      class: "input",
      trigger: "User  passes   bad data",
      manifestation: "Crash  at  parse  time",
    });
    expect(fp1).toBe(fp2);
  });

  it("case differences do not change the fingerprint", () => {
    const fp1 = computeFingerprint(baseNode);
    const fp2 = computeFingerprint({
      class: "INPUT",
      trigger: "USER PASSES BAD DATA",
      manifestation: "CRASH AT PARSE TIME",
    });
    expect(fp1).toBe(fp2);
  });

  it("mixed case + extra whitespace is still the same fingerprint", () => {
    const fp1 = computeFingerprint(baseNode);
    const fp2 = computeFingerprint({
      class: "  Input  ",
      trigger: "  User Passes   Bad Data  ",
      manifestation: "  Crash At Parse Time  ",
    });
    expect(fp1).toBe(fp2);
  });
});

// ---------------------------------------------------------------------------
// assembleDocument — fingerprint stamped on every failure node
// ---------------------------------------------------------------------------

const fixtureUrl = new URL(
  "../../../spikes/failure-map/failure-map.v1.json",
  import.meta.url,
);
const fixture = JSON.parse(readFileSync(fileURLToPath(fixtureUrl), "utf8")) as {
  subject: { kind: string; ref?: string; title: string };
  nodes: unknown[];
  edges: unknown[];
};

const meta: Meta = {
  engineVersion: "0.0.0",
  generatedAt: "2026-06-24T00:00:00.000Z",
  adapter: "anthropic",
  model: "claude-sonnet-4-6",
  promptVersion: "v0",
  tokenUsage: { input: 100, output: 200, total: 300 },
};

describe("assembleDocument — fingerprint stamping", () => {
  it("stamps a fingerprint on every failure node in a newly assembled document", () => {
    const doc = assembleDocument({
      generation: { nodes: fixture.nodes, edges: fixture.edges },
      subject: { kind: "document", ref: fixture.subject.ref, title: fixture.subject.title },
      meta,
    });

    const failureNodes = doc.nodes.filter((n) => n.type === "failure");
    expect(failureNodes.length).toBeGreaterThan(0);

    for (const node of failureNodes) {
      expect(node.fingerprint).toBeDefined();
      expect(node.fingerprint).toMatch(/^[0-9a-f]{16}$/);
    }
  });

  it("assembling the same content twice yields identical fingerprints", () => {
    const opts = {
      generation: { nodes: fixture.nodes, edges: fixture.edges },
      subject: { kind: "document" as const, ref: fixture.subject.ref, title: fixture.subject.title },
      meta,
    };

    const doc1 = assembleDocument(opts);
    const doc2 = assembleDocument(opts);

    const fp1 = doc1.nodes
      .filter((n) => n.type === "failure")
      .map((n) => n.fingerprint);
    const fp2 = doc2.nodes
      .filter((n) => n.type === "failure")
      .map((n) => n.fingerprint);

    expect(fp1).toEqual(fp2);
  });

  it("flow nodes do NOT carry a fingerprint", () => {
    const doc = assembleDocument({
      generation: { nodes: fixture.nodes, edges: fixture.edges },
      subject: { kind: "document", ref: fixture.subject.ref, title: fixture.subject.title },
      meta,
    });

    const flowNodes = doc.nodes.filter((n) => n.type !== "failure");
    for (const node of flowNodes) {
      expect((node as { fingerprint?: unknown }).fingerprint).toBeUndefined();
    }
  });
});

// ---------------------------------------------------------------------------
// schema back-compat — existing committed maps still validate without fingerprint
// ---------------------------------------------------------------------------

import { failureMapSchema } from "@snag-run/core";

describe("failureNodeSchema — fingerprint is optional (back-compat)", () => {
  const validDoc = {
    schema: "failure-map/v1" as const,
    subject: { kind: "document" as const, title: "T" },
    meta,
    nodes: [
      {
        id: "f_crash",
        type: "failure" as const,
        label: "Crash",
        class: "input",
        silent: false,
        handled: false,
        reviewWouldMiss: true,
        trigger: "bad input",
        manifestation: "crash",
        suggestedFix: "validate",
        scores: { severity: 3, frequency: 2, detection: 4 },
        // no fingerprint field
      },
      { id: "start", type: "step" as const, label: "Start" },
    ],
    edges: [{ from: "start", to: "f_crash", type: "failure" as const }],
  };

  it("accepts a failure node without a fingerprint (back-compat)", () => {
    expect(failureMapSchema.safeParse(validDoc).success).toBe(true);
  });

  it("accepts a failure node WITH a fingerprint", () => {
    const withFp = {
      ...validDoc,
      nodes: [
        { ...validDoc.nodes[0], fingerprint: "abc0123456789def" },
        validDoc.nodes[1],
      ],
    };
    expect(failureMapSchema.safeParse(withFp).success).toBe(true);
  });
});
