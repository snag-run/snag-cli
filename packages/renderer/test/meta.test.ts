import { beforeEach, describe, expect, it, vi } from "vitest";
import { mount } from "../src/index.js";
import * as lintMod from "../src/lint.js";
import type { Edge, Node } from "@snag-run/core";

// #86 — the viewer's meta handling: surface the degraded "context may be
// incomplete" flag and soft-lint findings (so a degraded/linty map isn't
// graded as clean), and keep adapter/model provenance OUT of the default
// render (it's revealable behind a toggle, to protect blind map comparisons).
// Driven headless against the constructed DOM, same seam as mount.test.ts.

// A minimal valid happy-path map: one step -> terminal, plus one failure mode
// branching off the step. Clean: no orphan/unreachable/no-terminal lint.
function cleanDoc(): { subject: { title: string }; nodes: Node[]; edges: Edge[] } {
  const nodes: Node[] = [
    { id: "start", type: "step", label: "Start" },
    { id: "done", type: "terminal", label: "Done" },
    {
      id: "f_boom",
      type: "failure",
      label: "It explodes",
      class: "liveness",
      silent: true,
      handled: false,
      reviewWouldMiss: true,
      trigger: "a thing happens",
      manifestation: "boom",
      suggestedFix: "do not",
      scores: { severity: 4, frequency: 3, detection: 2 },
    },
  ];
  const edges: Edge[] = [
    { from: "start", to: "done", type: "happy" },
    { from: "start", to: "f_boom", type: "failure" },
  ];
  return { subject: { title: "Test map" }, nodes, edges };
}

let container: HTMLElement;

beforeEach(() => {
  document.body.innerHTML = "";
  container = document.createElement("div");
  document.body.appendChild(container);
});

function statusEl(): HTMLElement {
  return container.querySelector('[data-ref="mapStatus"]') as HTMLElement;
}

describe("map-status notice (#86)", () => {
  it("hides the status bar when there is no degraded flag, no lint, no provenance", () => {
    const handle = mount(container, cleanDoc());
    const status = statusEl();
    expect(status).toBeTruthy();
    expect(status.getAttribute("data-shown")).toBeNull();
    expect(status.innerHTML.trim()).toBe("");
    handle.destroy();
  });

  it("surfaces the degraded 'context may be incomplete' flag when meta.gatherStoppedAtCap is true", () => {
    const doc = { ...cleanDoc(), meta: { gatherStoppedAtCap: true } };
    const handle = mount(container, doc);
    const status = statusEl();
    expect(status.getAttribute("data-shown")).toBe("yes");
    expect(status.classList.contains("degraded")).toBe(true);
    expect(status.textContent?.toLowerCase()).toContain("may be incomplete");
    handle.destroy();
  });

  it("does NOT mark degraded when gatherStoppedAtCap is absent", () => {
    const handle = mount(container, { ...cleanDoc(), meta: { adapter: "anthropic" } });
    const status = statusEl();
    expect(status.classList.contains("degraded")).toBe(false);
    handle.destroy();
  });

  it("does NOT mark degraded when gatherStoppedAtCap is false", () => {
    const handle = mount(container, { ...cleanDoc(), meta: { gatherStoppedAtCap: false } });
    const status = statusEl();
    expect(status.classList.contains("degraded")).toBe(false);
    handle.destroy();
  });

  it("surfaces a 'could not recompute' notice (and stays visible) when lintAnalysis throws", () => {
    // Force the recompute itself to throw. The bar must stay visible and flag
    // the lint status as UNKNOWN — NOT silently read as a clean map (#86).
    const spy = vi.spyOn(lintMod, "lintAnalysis").mockImplementation(() => {
      throw new Error("boom");
    });
    const handle = mount(container, cleanDoc());
    const status = statusEl();
    expect(status.getAttribute("data-shown")).toBe("yes");
    expect(status.textContent?.toLowerCase()).toContain("could not be recomputed");
    handle.destroy();
    spy.mockRestore();
  });

  it("surfaces soft-lint findings recomputed from the analysis (not logs-only)", () => {
    // Drop both edges so the failure node has no incoming edge (orphan-failure)
    // and the terminal is unreachable from the spine (unreachable-node).
    const doc = cleanDoc();
    doc.edges = [];
    const handle = mount(container, doc);
    const status = statusEl();
    expect(status.getAttribute("data-shown")).toBe("yes");
    const items = status.querySelectorAll("li");
    expect(items.length).toBeGreaterThan(0);
    const text = status.textContent?.toLowerCase() ?? "";
    expect(text).toContain("branches off nothing");
    handle.destroy();
  });

  it("surfaces both degraded and lint together", () => {
    const doc = cleanDoc();
    doc.edges = [{ from: "start", to: "done", type: "branch" }];
    const handle = mount(container, { ...doc, meta: { gatherStoppedAtCap: true } });
    const status = statusEl();
    expect(status.classList.contains("degraded")).toBe(true);
    expect(status.textContent?.toLowerCase()).toContain("may be incomplete");
    expect(status.querySelectorAll("li").length).toBeGreaterThan(0);
    handle.destroy();
  });
});

describe("provenance hiding (#86)", () => {
  it("does NOT show adapter/model in the default render", () => {
    const doc = {
      ...cleanDoc(),
      meta: { adapter: "anthropic", model: "claude-sonnet-4-6" },
    };
    const handle = mount(container, doc);
    const status = statusEl();
    // The provenance block exists but is inside a CLOSED <details>, so model is
    // not visible by default.
    const details = status.querySelector("details.provenance") as HTMLDetailsElement;
    expect(details).toBeTruthy();
    expect(details.open).toBe(false);
    // The visible summary must not leak the model/adapter value.
    const summary = details.querySelector("summary");
    expect(summary?.textContent ?? "").not.toContain("claude-sonnet-4-6");
    expect(summary?.textContent ?? "").not.toContain("anthropic");
    handle.destroy();
  });

  it("keeps the model value available behind the reveal (in the DOM, openable)", () => {
    const doc = {
      ...cleanDoc(),
      meta: { adapter: "anthropic", model: "claude-sonnet-4-6", providerName: "Anthropic" },
      subject: { title: "Test map", sourceSha: "deadbeef" },
    };
    const handle = mount(container, doc);
    const details = statusEl().querySelector("details.provenance") as HTMLDetailsElement;
    const grid = details.querySelector(".prov-grid") as HTMLElement;
    expect(grid.textContent).toContain("claude-sonnet-4-6");
    expect(grid.textContent).toContain("anthropic");
    expect(grid.textContent).toContain("Anthropic");
    expect(grid.textContent).toContain("deadbeef");
    handle.destroy();
  });

  it("renders no provenance block when meta carries no provenance fields", () => {
    const handle = mount(container, { ...cleanDoc(), meta: { gatherStoppedAtCap: true } });
    expect(statusEl().querySelector("details.provenance")).toBeNull();
    handle.destroy();
  });
});
