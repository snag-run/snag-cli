// Agent-ready fix prompt for one failure mode (Cursor / Claude Code / Copilot
// style), lifted from the spike's fixPrompt(). Pure string assembly over a
// RenderNode — no DOM, so it stays unit-testable.

import type { RenderNode } from "./elements.js";

export function fixPrompt(f: RenderNode, subject: string): string {
  const sc = f.scores;
  const loc = f.ref || "unknown location";
  const flags = [
    f.severity,
    sc ? `RPN ${f.rpn} (S${sc.severity}×F${sc.frequency}×D${sc.detection})` : null,
    f.silent ? "silent — no error or crash" : null,
    f.reviewMiss ? "emergent — correct on paper, surfaces only at runtime" : null,
    f.handled ? "partially handled today" : "currently unhandled",
  ].filter(Boolean);

  const out: (string | null)[] = [
    `You are fixing ONE failure mode found by a failure-mode analysis of ${subject}.`,
    ``,
    `## Location`,
    loc,
    f.origin ? `Occurs at the "${f.origin}" step of the flow.` : null,
    ``,
    `## Failure mode`,
    f.label.replace(/\n/g, " "),
    flags.join(" · "),
    ``,
    `## What goes wrong`,
    `Trigger: ${f.trigger}`,
    `Symptom: ${f.manifests}`,
    f.suggestedFix ? `` : null,
    f.suggestedFix
      ? `## Suggested direction${f.fixEffort ? ` (effort: ${f.fixEffort})` : ""}`
      : null,
    f.suggestedFix ? f.suggestedFix : null,
    ``,
    `## Task`,
    `1. Open ${loc} and read the surrounding function before changing anything; confirm this failure mode is actually reachable.`,
    `2. Implement a minimal fix for the trigger above.${f.silent ? " Because this failure is silent, also make the failure path observable (log / metric / surfaced error) as part of the fix." : ""}`,
    `3. Do not introduce new failure modes (no swallowed errors, no blocking the happy path).`,
    `4. Add a regression test that reproduces the trigger and fails before your change.`,
  ];
  return out.filter((l): l is string => l !== null).join("\n");
}
