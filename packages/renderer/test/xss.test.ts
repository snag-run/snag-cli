import { describe, it, expect } from "vitest";
import { mount } from "../src/mount.js";
import { hostPage } from "../src/host-page.js";

// Regression for #160: a committed/cloned `.snag/maps/*.json` is untrusted input
// the viewer never re-validates, and `mount()` interpolates node `id` and
// `fixEffort` into HTML attributes/markup. The Zod schema (node id ^[a-z0-9_]+$,
// fixEffort enum) only binds at GENERATE time, so the renderer must escape these
// itself. Before the fix the payload below rendered live <img onerror> elements.
describe("#160 — stored XSS from an unvalidated committed map", () => {
  it("neutralises markup injected via failure node id and fixEffort", () => {
    const el = document.createElement("div");
    document.body.appendChild(el);

    const idPayload = 'x"><img src=q onerror="window.__xss_id=1">';
    const effortPayload = '"><img src=q onerror="window.__xss_effort=1">';
    const malicious = {
      nodes: [
        { id: "s1", label: "start", type: "step" },
        {
          id: idPayload,
          label: "boom",
          type: "failure",
          class: "c",
          silent: false,
          handled: false,
          reviewWouldMiss: false,
          trigger: "t",
          manifestation: "m",
          suggestedFix: "f",
          fixEffort: effortPayload,
          scores: { severity: 5, frequency: 5, detection: 5 },
        },
      ],
      edges: [{ from: "s1", to: idPayload, type: "failure" }],
    };

    mount(el, malicious as never, { headless: true });

    // No injected <img> survived into the DOM — the payload is inert text now.
    expect(el.querySelectorAll('img[src="q"]').length).toBe(0);
    // The attribute breakout is escaped, not raw.
    expect(el.innerHTML).not.toContain('data-id="x"><img');
    expect(el.innerHTML).toContain("&quot;");
  });

  it("neutralises a malicious node `type` (kind) when a flow node is selected", () => {
    const el = document.createElement("div");
    document.body.appendChild(el);
    const kindPayload = '<img src=q onerror="window.__xss_kind=1">';
    const doc = {
      // A non-failure node whose `type` is attacker-controlled: showDetail()
      // falls back to the raw kind for an unknown type (#164).
      nodes: [
        { id: "s1", label: "start", type: kindPayload },
        { id: "t1", label: "end", type: "terminal" },
      ],
      edges: [{ from: "s1", to: "t1", type: "happy" }],
    };
    const handle = mount(el, doc as never, { headless: true });
    // Select the node — drives showDetail() into the panel.
    handle.cy.getElementById("s1").emit("tap");

    expect(el.querySelectorAll('img[src="q"]').length).toBe(0);
    expect(el.innerHTML).toContain("&lt;img");
  });
});

describe("#160 — host page escapes its interpolated fields", () => {
  it("escapes quotes and angle brackets in the <title>", () => {
    const html = hostPage({ title: 'pwn"><script>alert(1)</script>' });
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&quot;");
    expect(html).toContain("&lt;script&gt;");
  });

  it("escapes a breakout payload in the data-map-endpoint attribute", () => {
    // mapEndpoint lands in the double-quoted data-map-endpoint attribute, so a
    // `"`-breakout must be neutralised there too (#164).
    const html = hostPage({ mapEndpoint: 'x"><img src=q onerror=1>' });
    expect(html).not.toContain('data-map-endpoint="x"><img');
    expect(html).toContain("&quot;");
    expect(html).toContain("&lt;img");
  });
});
