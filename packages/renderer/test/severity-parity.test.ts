import { describe, expect, it } from "vitest";
import { severityBand, SEVERITY_BANDS, type Node } from "@snag-run/core";
import { mapNode } from "../src/elements.js";

// #87 — single source of truth for severity band. The 1-5 -> band derivation
// lives in exactly one place (engine's `severityBand`); the renderer derives the
// band it *displays* through `mapNode` (elements.ts), which calls that same
// engine util. This test is the cross-boundary guard the issue asks for: it
// asserts the band the renderer displays equals the band the engine emits across
// every threshold edge, so the two can never drift even if one side is edited in
// isolation.

/** A minimal valid failure node carrying the given severity score. */
function failureNode(severity: number): Node {
  return {
    id: "f_probe",
    type: "failure",
    class: "logic",
    label: "probe",
    silent: false,
    handled: false,
    reviewWouldMiss: false,
    trigger: "t",
    manifestation: "m",
    suggestedFix: "fix",
    scores: { severity, frequency: 1, detection: 1 },
  } as Node;
}

describe("severity band parity (engine-emitted == renderer-displayed)", () => {
  // 1-5 spans every band and its threshold edges: 5 (critical), 4 (high),
  // 3 (medium), 2 and 1 (the low boundary).
  for (const score of [1, 2, 3, 4, 5]) {
    it(`severity ${score}: renderer band matches engine band`, () => {
      const displayed = mapNode(failureNode(score)).severity;
      expect(displayed).toBe(severityBand(score));
    });
  }

  it("the displayed band is always one of the engine's bands", () => {
    for (const score of [1, 2, 3, 4, 5]) {
      const displayed = mapNode(failureNode(score)).severity;
      expect(SEVERITY_BANDS).toContain(displayed);
    }
  });
});
