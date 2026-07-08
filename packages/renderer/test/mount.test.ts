import { beforeEach, describe, expect, it } from "vitest";
import { mount } from "../src/index.js";
import { loadFixture } from "./fixture.js";

// mount() is the framework-agnostic public entry: given a DOM container and a
// failure-map/v1 document (or its { nodes, edges }), it builds the viewer
// scaffold and the Cytoscape graph. happy-dom has no layout/canvas, so we drive
// the dagre layout in a headless mode and assert on the constructed graph,
// the rendered FMEA table, and teardown/idempotency — not on pixel geometry.

const doc = loadFixture();

const FAILURE_COUNT = doc.nodes.filter((n) => n.type === "failure").length;
const GROUP_COUNT = new Set(
  doc.nodes.map((n) => n.group).filter(Boolean),
).size;

let container: HTMLElement;

beforeEach(() => {
  document.body.innerHTML = "";
  container = document.createElement("div");
  document.body.appendChild(container);
});

describe("mount(el, mapDoc)", () => {
  it("constructs a Cytoscape graph with the fixture's nodes + groups + edges", () => {
    const handle = mount(container, doc);
    const cy = handle.cy;
    expect(cy.nodes().length).toBe(doc.nodes.length + GROUP_COUNT);
    expect(cy.edges().length).toBe(doc.edges.length);
    handle.destroy();
  });

  it("accepts the bare generation surface ({ nodes, edges })", () => {
    const handle = mount(container, { nodes: doc.nodes, edges: doc.edges });
    expect(handle.cy.nodes().length).toBe(doc.nodes.length + GROUP_COUNT);
    handle.destroy();
  });

  it("renders one FMEA table row per failure mode, sorted by RPN by default", () => {
    const handle = mount(container, doc);
    const rows = container.querySelectorAll('[data-ref="modes-table"] tbody tr');
    expect(rows.length).toBe(FAILURE_COUNT);
    const rpns = [...rows].map((r) =>
      Number(r.querySelector("td.rpn")?.textContent),
    );
    const sorted = [...rpns].sort((a, b) => b - a);
    expect(rpns).toEqual(sorted);
    handle.destroy();
  });

  it("colors failure nodes by the severity band derived from scores", () => {
    const handle = mount(container, doc);
    // critical (sev 5) -> #f85149; the node carries the derived band as data.
    const ttl = handle.cy.getElementById("f_boot_ttl");
    expect(ttl.data("severity")).toBe("critical");
    expect(ttl.data("kind")).toBe("failure");
    handle.destroy();
  });

  it("is teardownable: destroy() empties the container and the graph", () => {
    const handle = mount(container, doc);
    handle.destroy();
    expect(container.children.length).toBe(0);
    expect(handle.cy.destroyed()).toBe(true);
  });

  it("is idempotent: re-mounting onto a used container yields a fresh graph", () => {
    const first = mount(container, doc);
    first.destroy();
    const second = mount(container, doc);
    expect(second.cy.nodes().length).toBe(doc.nodes.length + GROUP_COUNT);
    expect(
      container.querySelectorAll('[data-ref="modes-table"] tbody tr').length,
    ).toBe(FAILURE_COUNT);
    second.destroy();
  });
});
