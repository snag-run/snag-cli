// mount(el, mapDoc) — the framework-agnostic public entry. Given a DOM
// container and a failure-map/v1 document (or its bare { nodes, edges }), it
// injects the viewer scaffold, builds the Cytoscape Happy Path -> Failure Map,
// and wires the FMEA tables, filters and per-finding fix-prompt copy/preview.
// No view framework, no server, no CLI: the CLI's `snag view` (#30) and a future
// LiveView phx-hook both call this same function.
//
// The wiring is lifted from the spike's init() IIFE; the only structural change
// is scoping (document.getElementById -> queries under the host element) so
// multiple maps can coexist and the host can be torn down. Severity is the
// derived band (elements.ts), not a categorical field.

import cytoscape, { type Core } from "cytoscape";
import escapeHtml from "escape-html";
import { dagreExt } from "./dagre-ext.js";
import { severityBand, type Edge, type Node } from "@snag-run/core";
import { lintAnalysis } from "./lint.js";
import {
  failureRows,
  toElements,
  type MapInput,
  type RenderNode,
} from "./elements.js";
import { STYLE, LAYOUT } from "./style.js";
import { fixPrompt } from "./fix-prompt.js";
import { SCAFFOLD_CSS, SCAFFOLD_HTML } from "./scaffold.js";

// Register the dagre layout once per process (idempotent in practice).
let dagreRegistered = false;
function ensureDagre(): void {
  if (dagreRegistered) return;
  cytoscape.use(dagreExt);
  dagreRegistered = true;
}

/**
 * The engine-stamped provenance the viewer can reveal but never shows by
 * default — surfacing adapter/model in the default render would undermine the
 * blind map comparison the snapshot filename deliberately protects (#86,
 * map node `f_blind_comparison_bias`). Optional + permissive: the renderer
 * consumes whatever a committed `meta` carries without re-validating it.
 */
export interface MountMeta {
  /** Liveness/degrade flag (#83): the agentic gather loop hit its step ceiling
   * without converging, so the map was emitted from possibly-incomplete
   * context. Surfaced prominently when true. */
  gatherStoppedAtCap?: boolean;
  /** API protocol/SDK provenance — hidden by default. */
  adapter?: string;
  /** Model id provenance — hidden by default. */
  model?: string;
  /** User-declared vendor label provenance — hidden by default. */
  providerName?: string;
}

/** A failure-map/v1 document, or just the analysis surface mount() needs. */
export type MountInput = MapInput & {
  subject?: { title?: string; sourceSha?: string };
  /** Engine-stamped provenance/degrade envelope. Absent on the bare generation
   * surface and on already-committed maps without it; the viewer renders
   * unchanged when it's missing. */
  meta?: MountMeta;
};

/** Optional mount tuning. */
export interface MountOptions {
  /**
   * Force the canvas-free ("null") Cytoscape renderer. Auto-detected by
   * default: true when no 2D canvas is available (e.g. happy-dom/jsdom under
   * test). The full graph model — nodes, edges, data, computed style, dagre
   * layout — is built either way; only pixel painting is skipped.
   */
  headless?: boolean;
}

/** True when the environment can't paint a 2D canvas (headless/test DOM). */
function canvasUnavailable(): boolean {
  try {
    const ctx = document.createElement("canvas").getContext("2d");
    return ctx === null;
  } catch {
    return true;
  }
}

/** Handle returned by mount(): the live graph + a teardown. */
export interface MountHandle {
  /** The underlying Cytoscape instance (escape hatch for hosts/tests). */
  cy: Core;
  /** Tear down the graph and empty the host container (idempotent). */
  destroy(): void;
}

const SEV_RANK: Record<string, number> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
};
const EFFORT_RANK: Record<string, number> = {
  trivial: 1,
  small: 2,
  medium: 3,
  large: 4,
};
const TEXT_KEYS = new Set(["label", "trigger", "ref", "suggestedFix"]);

// HTML-escape for BOTH text and attribute-value contexts, via the audited
// `escape-html` (escapes & < > " '). The quote escapes are load-bearing, not
// cosmetic: `id`/`fixEffort` are interpolated into double-quoted attributes (e.g.
// `data-id="${esc(f.id)}"`), so a `"` must be neutralised or a committed map could
// break out of the attribute. The schema constrains these fields at GENERATE time
// (node id ^[a-z0-9_]+$, fixEffort enum), but a committed/cloned `.snag/maps/*.json`
// is untrusted input the viewer never re-validates, so the renderer escapes rather
// than trusting its caller (#160). `String(s)` coerces the non-string callers (e.g.
// numbers) escape-html would otherwise reject.
function esc(s: unknown): string {
  return escapeHtml(String(s));
}
function sevClass(s: string | null): string {
  return s === "critical"
    ? "crit"
    : s === "high"
      ? "high"
      : s === "medium"
        ? "med"
        : "low";
}
function effTag(e: string | null): string {
  return e ? `<span class="eff eff-${esc(e)}">${esc(e)}</span>` : '<span class="dot-no">·</span>';
}
function pips(v: number): string {
  let s = "";
  for (let i = 1; i <= 5; i++) s += `<span class="pip${i <= v ? " on" : ""}"></span>`;
  return s;
}
function scoreRow(l: string, v: number): string {
  return `<div class="score"><span class="score-l">${l}</span><span class="pips">${pips(v)}</span><span class="score-v">${v}/5</span></div>`;
}
function scoreBars(f: RenderNode): string {
  if (!f.scores) return '<div class="rpn-line">no risk scores</div>';
  const s = f.scores;
  return `<div class="scorebox">
    ${scoreRow("Severity", s.severity)}${scoreRow("Frequency", s.frequency)}${scoreRow("Detection", s.detection)}
    <div class="rpn-line">RPN = ${s.severity} × ${s.frequency} × ${s.detection} = <b>${f.rpn}</b> <span class="rpn-max">/ 125</span></div>
  </div>`;
}

let stylesInjected = false;
function ensureStyles(): void {
  if (stylesInjected || typeof document === "undefined") return;
  const style = document.createElement("style");
  style.dataset.snagRenderer = "";
  style.textContent = SCAFFOLD_CSS;
  document.head.appendChild(style);
  stylesInjected = true;
}

// Human-facing copy for each soft-lint code (lint.ts). Recomputed from the
// committed { nodes, edges } at view time — soft-lint findings are a
// generate-time artifact and are not persisted in the map document, so the
// viewer re-runs the same pure checks rather than reading logs it never sees.
const LINT_LABELS: Record<string, string> = {
  "orphan-failure": "a failure mode branches off nothing on the map",
  "no-terminal-reach": "the happy-path spine never reaches a success terminal",
  "unreachable-node": "a flow node is unreachable from the happy path",
};

/**
 * Build the full provenance reveal (adapter / model / provider). Hidden behind
 * a collapsed <details> so it is available but never shown in the default
 * render (#86, `f_blind_comparison_bias`): the snapshot filename keeps map
 * comparisons blind, so the viewer must not leak adapter/model up front either.
 */
function provenanceHtml(mapDoc: MountInput): string {
  const rows: Array<[string, string]> = [];
  if (mapDoc.meta?.adapter) rows.push(["Adapter", mapDoc.meta.adapter]);
  if (mapDoc.meta?.model) rows.push(["Model", mapDoc.meta.model]);
  if (mapDoc.meta?.providerName)
    rows.push(["Provider", mapDoc.meta.providerName]);
  if (mapDoc.subject?.sourceSha)
    rows.push(["Source SHA", mapDoc.subject.sourceSha]);
  if (!rows.length) return "";
  const grid = rows
    .map(
      ([k, v]) =>
        `<span class="prov-k">${esc(k)}</span><span class="prov-v">${esc(v)}</span>`,
    )
    .join("");
  // closed by default → kept out of the default render.
  return `<details class="provenance">
    <summary>Provenance (model / adapter — hidden to keep comparisons blind)</summary>
    <div class="prov-grid">${grid}</div>
  </details>`;
}

/**
 * Populate (and show) the map-status notice: the degraded "context may be
 * incomplete" flag and any soft-lint findings, so a viewer can't grade a
 * degraded/linty map as if it were clean (#86, `f_agentic_step_cap_silent_incomplete`
 * + `f_llm_soft_lint_hidden`). Provenance is appended hidden. When a map has no
 * degraded flag, no lint findings and no provenance, the bar stays empty and
 * hidden — maps without these fields render unchanged.
 */
function renderMapStatus(statusEl: HTMLElement, mapDoc: MountInput): void {
  const degraded = mapDoc.meta?.gatherStoppedAtCap === true;
  // Recompute structural soft-lint over the rendered analysis. lintAnalysis is
  // pure over { nodes, edges } and never throws on findings.
  let lint: ReturnType<typeof lintAnalysis>;
  let lintFailed = false;
  try {
    lint = lintAnalysis({ nodes: mapDoc.nodes, edges: mapDoc.edges });
  } catch {
    // If the recompute itself throws, the lint status is UNKNOWN — surface that
    // visibly rather than letting an empty result read as a clean map (#86).
    lintFailed = true;
    lint = [];
  }
  const prov = provenanceHtml(mapDoc);

  if (!degraded && !lintFailed && lint.length === 0 && !prov) {
    statusEl.removeAttribute("data-shown");
    statusEl.innerHTML = "";
    return;
  }

  statusEl.classList.toggle("degraded", degraded);
  const parts: string[] = [];
  if (degraded) {
    parts.push(
      `<div class="status-head">⚠ This map may be incomplete — the analysis stopped at its step cap before converging, so it was built from partial context. Judge it accordingly.</div>`,
    );
  }
  if (lint.length) {
    const items = lint
      .map((w) => {
        const label = LINT_LABELS[w.code] ?? w.message;
        const where = w.nodeId ? ` <code>${esc(w.nodeId)}</code>` : "";
        return `<li>${esc(label)}${where}</li>`;
      })
      .join("");
    const head = degraded ? "" : `<div class="status-head">Map warnings</div>`;
    parts.push(`${head}<ul>${items}</ul>`);
  }
  if (lintFailed) {
    parts.push(
      `<div class="status-head">⚠ Map warnings could not be recomputed in this viewer. Treat this map as unverified.</div>`,
    );
  }
  parts.push(prov);
  statusEl.innerHTML = parts.join("");
  statusEl.setAttribute("data-shown", "yes");
}

export function mount(
  el: HTMLElement,
  mapDoc: MountInput,
  options: MountOptions = {},
): MountHandle {
  ensureDagre();
  ensureStyles();
  const headless = options.headless ?? canvasUnavailable();

  const subject = mapDoc.subject?.title ?? "the analyzed code";

  // Build the scoped scaffold. Re-mounting a used container is supported:
  // we overwrite its contents, so mount() is idempotent on the host.
  el.classList.add("snag-root");
  el.innerHTML = SCAFFOLD_HTML;
  function ref<T extends HTMLElement = HTMLElement>(name: string): T {
    return el.querySelector(`[data-ref="${name}"]`) as T;
  }
  const refAll = (sel: string): NodeListOf<HTMLElement> =>
    el.querySelectorAll<HTMLElement>(sel);

  const subtitle = ref("subtitle");
  if (mapDoc.subject?.title) subtitle.textContent = "— " + mapDoc.subject.title;

  // ---- map-status notice: degraded flag + soft-lint + (hidden) provenance ----
  renderMapStatus(ref("mapStatus"), mapDoc);

  const cleanups: Array<() => void> = [];
  const on = (
    node: EventTarget,
    type: string,
    fn: EventListenerOrEventListenerObject,
  ): void => {
    node.addEventListener(type, fn);
    cleanups.push(() => node.removeEventListener(type, fn));
  };

  const cy = cytoscape({
    container: ref("cy"),
    elements: toElements(mapDoc),
    // Leave wheelSensitivity at Cytoscape's default (1): setting it to any
    // value — even 1 — triggers a "custom wheel sensitivity" warning.
    style: STYLE,
    layout: LAYOUT,
    // The canvas renderer needs a real 2D context; fall back to the null
    // renderer headless so the graph model + dagre layout still build.
    ...(headless ? { renderer: { name: "null" } } : {}),
  });

  const failures = failureRows(mapDoc);
  const byId = new Map(failures.map((f) => [f.id, f]));

  // ---- detail panel ----
  const panel = ref("panel");
  let currentDetail: RenderNode | null = null;
  const kindLabels: Record<string, string> = {
    step: "Happy-path step",
    decision: "Decision point",
    terminal: "Terminal — success",
    recovery: "Recovery path",
  };
  function showDetail(d: RenderNode): void {
    currentDetail = d.kind === "failure" ? d : null;
    if (d.kind !== "failure") {
      // kindLabels covers the known node types; the fallback is the raw node
      // `type` from an untrusted committed map, so escape it (#164 — a hand-edited
      // type like `<img onerror=…>` would otherwise execute when the node is
      // selected). The known labels are static, but esc() is harmless on them.
      const kindLabel = kindLabels[d.kind] ?? d.kind;
      panel.innerHTML = `
        <p class="node-title">${esc(d.label)}</p>
        <span class="kind-tag">${esc(kindLabel)}</span>
        <p style="color:var(--muted)">Part of the happy path / control flow. Select a
        <b style="color:var(--text)">failure node</b> (the colored ones branching off) to see how it can go wrong.</p>`;
      return;
    }
    panel.innerHTML = `
      <p class="node-title">${esc(d.label)}</p>
      <span class="kind-tag">Failure mode</span>
      <div class="badges">
        <span class="snag-badge ${sevClass(d.severity)}">${esc(d.severity)}</span>
        ${d.silent ? '<span class="snag-badge silent">silent</span>' : ""}
        <span class="snag-badge ${d.handled ? "handled" : "unhandled"}">${d.handled ? "addressed" : "unaddressed"}</span>
        ${d.reviewMiss ? '<span class="snag-badge emergent">emergent</span>' : ""}
      </div>
      ${d.scores ? `<div class="field"><div class="snag-label">Risk score</div>${scoreBars(d)}</div>` : ""}
      <div class="field"><div class="snag-label">Trigger</div><div class="val">${esc(d.trigger)}</div></div>
      <div class="field"><div class="snag-label">How it manifests</div><div class="val">${esc(d.manifests)}</div></div>
      ${d.suggestedFix ? `<div class="field fix"><div class="snag-label">Suggested fix ${d.fixEffort ? "· " + effTag(d.fixEffort) : ""}</div><div class="val">${esc(d.suggestedFix)}</div></div>` : ""}
      <div class="field"><div class="snag-label">Source reference</div><div class="val ref">${esc(d.ref)}</div></div>
      ${d.suggestedFix ? `<div class="panel-copy"><button class="copybtn" data-preview="prompt">👁 Preview</button><button class="copybtn" data-copy="prompt">📋 Copy prompt</button></div>` : ""}`;
  }

  // ---- toast + clipboard ----
  const toastEl = ref("toast");
  let toastTimer: ReturnType<typeof setTimeout> | undefined;
  function toast(msg: string): void {
    toastEl.textContent = msg;
    toastEl.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove("show"), 1600);
  }
  function copyText(text: string, btn?: HTMLElement, msg?: string): void {
    const done = (): void => {
      toast(msg || "Copied fix prompt");
      if (btn) {
        btn.classList.add("copied");
        setTimeout(() => btn.classList.remove("copied"), 1000);
      }
    };
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(text).then(done, () => toast("Copy failed — clipboard blocked"));
    } else {
      toast("Copy failed — clipboard blocked");
    }
  }

  // ---- prompt modal ----
  const modal = ref("promptModal");
  const promptText = ref("promptText");
  const promptTitle = ref("promptTitle");
  function openPrompt(f: RenderNode | undefined): void {
    if (!f) return;
    promptTitle.textContent = f.label.replace(/\n/g, " ");
    promptText.textContent = fixPrompt(f, subject);
    modal.hidden = false;
  }
  function closePrompt(): void {
    modal.hidden = true;
  }
  on(ref("promptClose"), "click", closePrompt);
  on(ref("promptCopy"), "click", () => copyText(promptText.textContent ?? "", ref("promptCopy")));
  on(modal, "click", (e) => {
    if (e.target === modal) closePrompt();
  });
  on(document, "keydown", (e) => {
    if ((e as KeyboardEvent).key === "Escape" && !modal.hidden) closePrompt();
  });

  on(panel, "click", (e) => {
    if (!currentDetail) return;
    const t = e.target as HTMLElement;
    if (t.closest('[data-preview="prompt"]')) openPrompt(currentDetail);
    else if (t.closest('[data-copy="prompt"]')) copyText(fixPrompt(currentDetail, subject));
  });

  // ---- shared filter (graph + both tables stay in sync) ----
  const ui = {
    showFailures: ref<HTMLInputElement>("showFailures"),
    silentOnly: ref<HTMLInputElement>("silentOnly"),
    unaddressedOnly: ref<HTMLInputElement>("unaddressedOnly"),
    openWrap: ref("openWrap"),
  };
  const activeSev = new Set(["critical", "high", "medium", "low"]);
  function failureVisible(d: RenderNode): boolean {
    if (!ui.showFailures.checked) return false;
    if (!d.severity || !activeSev.has(d.severity)) return false;
    if (ui.silentOnly.checked && !d.silent) return false;
    if (ui.unaddressedOnly.checked && d.handled) return false;
    return true;
  }

  function cellVal(f: RenderNode, key: string): number | string {
    if (key === "rpn") return f.rpn || 0;
    if (key === "severity") return SEV_RANK[f.severity ?? ""] ?? 0;
    if (key === "fixEffort") return EFFORT_RANK[f.fixEffort ?? ""] ?? 0;
    if (key === "silent") return f.silent ? 1 : 0;
    if (key === "handled") return f.handled ? 1 : 0;
    if (key === "reviewMiss") return f.reviewMiss ? 1 : 0;
    if (TEXT_KEYS.has(key)) {
      return String((f as unknown as Record<string, unknown>)[key] ?? "").toLowerCase();
    }
    return 0;
  }

  const tcount = ref("tcount");

  function selectNode(id: string): void {
    const node = cy.getElementById(id);
    cy.nodes().removeClass("selected");
    if (node && node.length) {
      node.addClass("selected");
      showDetail(node.data() as RenderNode);
      if (node.style("display") !== "none") {
        cy.animate({ center: { eles: node } }, { duration: 300 });
      }
    }
    refAll(".tablewrap tbody tr").forEach((r) =>
      r.classList.toggle("rowsel", (r as HTMLElement).dataset.id === id),
    );
  }

  // generic sortable table bound to shared `failures` + filter, w/ dbl-click breakdown
  function makeTable(
    tableEl: HTMLElement,
    rowHtml: (f: RenderNode) => string,
    defaultKey: string,
  ): () => number {
    const thead = tableEl.querySelector("thead") as HTMLTableSectionElement;
    const tbody = tableEl.querySelector("tbody") as HTMLTableSectionElement;
    const state = { key: defaultKey, dir: "desc" as "asc" | "desc" };
    function render(): number {
      const rows = failures.filter(failureVisible).sort((a, b) => {
        const av = cellVal(a, state.key);
        const bv = cellVal(b, state.key);
        let c = av < bv ? -1 : av > bv ? 1 : 0;
        if (state.dir === "desc") c = -c;
        if (c !== 0) return c;
        return b.rpn - a.rpn || a.label.localeCompare(b.label);
      });
      tbody.innerHTML = rows.map(rowHtml).join("");
      thead.querySelectorAll("th").forEach((th) => {
        const old = th.querySelector(".arrow");
        if (old) old.remove();
        if ((th as HTMLElement).dataset.key === state.key) {
          const s = document.createElement("span");
          s.className = "arrow";
          s.textContent = state.dir === "asc" ? "▲" : "▼";
          th.appendChild(s);
        }
      });
      return rows.length;
    }
    on(thead, "click", (e) => {
      const th = (e.target as HTMLElement).closest("th") as HTMLElement | null;
      if (!th || !th.dataset.key) return;
      const k = th.dataset.key;
      if (state.key === k) state.dir = state.dir === "asc" ? "desc" : "asc";
      else {
        state.key = k;
        state.dir = TEXT_KEYS.has(k) ? "asc" : "desc";
      }
      render();
      updateCount();
    });
    on(tbody, "click", (e) => {
      const target = e.target as HTMLElement;
      const pv = target.closest<HTMLElement>("[data-preview-id]");
      if (pv) {
        e.stopPropagation();
        openPrompt(byId.get(pv.dataset.previewId ?? ""));
        return;
      }
      const cp = target.closest<HTMLElement>("[data-copy-id]");
      if (cp) {
        e.stopPropagation();
        const f = byId.get(cp.dataset.copyId ?? "");
        if (f) copyText(fixPrompt(f, subject), cp);
        return;
      }
      const tr = target.closest("tr") as HTMLElement | null;
      if (!tr || tr.classList.contains("brk")) return;
      selectNode(tr.dataset.id ?? "");
    });
    on(tbody, "dblclick", (e) => {
      const tr = (e.target as HTMLElement).closest("tr") as HTMLElement | null;
      if (!tr || tr.classList.contains("brk")) return;
      const nxt = tr.nextElementSibling;
      if (nxt && nxt.classList.contains("brk")) {
        nxt.remove();
        return;
      }
      const f = byId.get(tr.dataset.id ?? "");
      if (!f) return;
      const cols = thead.querySelectorAll("th").length;
      const r = document.createElement("tr");
      r.className = "brk";
      r.innerHTML = `<td colspan="${cols}">${scoreBars(f)}</td>`;
      tr.after(r);
    });
    return render;
  }

  function statusCell(f: RenderNode): string {
    return f.handled
      ? '<span class="status-done">✓ addressed</span>'
      : '<span class="status-open">○ open</span>';
  }

  const renderModes = makeTable(
    ref("modes-table"),
    (f) => `
    <tr data-id="${esc(f.id)}" class="${f.handled ? "addressed" : ""}">
      <td class="ctr rpn">${f.rpn || "—"}</td>
      <td class="ctr"><span class="snag-badge ${sevClass(f.severity)}">${esc(f.severity)}</span></td>
      <td class="lbl">${esc(f.label.replace(/\n/g, " "))}</td>
      <td class="ctr">${f.silent ? '<span class="dot-silent">●</span>' : '<span class="dot-no">·</span>'}</td>
      <td class="ctr">${f.handled ? '<span class="dot-ok">✓</span>' : '<span class="dot-no">—</span>'}</td>
      <td class="ctr">${f.reviewMiss ? '<span class="dot-emergent">●</span>' : '<span class="dot-no">·</span>'}</td>
      <td class="trig">${esc(f.trigger)}</td>
      <td class="ref">${esc(f.ref)}</td>
    </tr>`,
    "rpn",
  );

  const renderFixes = makeTable(
    ref("fixes-table"),
    (f) => `
    <tr data-id="${esc(f.id)}" class="${f.handled ? "addressed" : ""}">
      <td class="ctr rpn">${f.rpn || "—"}</td>
      <td class="ctr"><span class="snag-badge ${sevClass(f.severity)}">${esc(f.severity)}</span></td>
      <td class="lbl">${esc(f.label.replace(/\n/g, " "))}</td>
      <td class="ref">${esc(f.ref)}</td>
      <td class="ctr">${statusCell(f)}</td>
      <td class="ctr">${effTag(f.fixEffort)}</td>
      <td class="fix">${esc(f.suggestedFix)}</td>
      <td class="ctr" style="white-space:nowrap"><button class="copybtn mini" data-preview-id="${esc(f.id)}" title="Preview prompt">👁</button> <button class="copybtn mini" data-copy-id="${esc(f.id)}" title="Copy prompt">📋</button></td>
    </tr>`,
    "rpn",
  );

  function updateCount(): void {
    const vis = failures.filter(failureVisible);
    const open = vis.filter((f) => !f.handled).length;
    const total = failures.length;
    const base =
      vis.length === total
        ? `<b>${total}</b> failure modes`
        : `<b>${vis.length}</b> of ${total} (filtered)`;
    tcount.innerHTML = `${base} · <b>${open}</b> unaddressed`;
  }
  function renderTables(): void {
    renderModes();
    renderFixes();
    updateCount();
  }

  on(ref("copyAll"), "click", () => {
    const vis = failures.filter(failureVisible);
    if (!vis.length) {
      toast("Nothing to copy");
      return;
    }
    const sep = "\n\n" + "─".repeat(48) + "\n\n";
    copyText(
      vis.map((f) => fixPrompt(f, subject)).join(sep),
      ref("copyAll"),
      `Copied ${vis.length} fix prompt${vis.length === 1 ? "" : "s"}`,
    );
  });

  refAll(".tab").forEach((btn) =>
    on(btn, "click", () => {
      refAll(".tab").forEach((b) => b.classList.toggle("active", b === btn));
      const t = (btn as HTMLElement).dataset.tab;
      (el.querySelector('[data-pane="modes"]') as HTMLElement).hidden = t !== "modes";
      (el.querySelector('[data-pane="fixes"]') as HTMLElement).hidden = t !== "fixes";
    }),
  );

  cy.on("tap", "node", (evt) => {
    if (evt.target.data("isGroup")) return;
    const id = evt.target.id();
    cy.nodes().removeClass("selected");
    evt.target.addClass("selected");
    showDetail(evt.target.data() as RenderNode);
    refAll(".tablewrap tbody tr").forEach((r) =>
      r.classList.toggle("rowsel", (r as HTMLElement).dataset.id === id),
    );
  });
  cy.on("tap", (evt) => {
    if (evt.target === cy) {
      cy.nodes().removeClass("selected");
      refAll(".tablewrap tbody tr").forEach((r) => r.classList.remove("rowsel"));
    }
  });

  function applyFilters(): void {
    ui.openWrap.classList.toggle("active", ui.unaddressedOnly.checked);
    cy.batch(() => {
      cy.nodes('[kind="failure"]').forEach((n) => {
        n.style("display", failureVisible(n.data() as RenderNode) ? "element" : "none");
      });
      cy.edges().forEach((e) => {
        const hidden =
          e.source().style("display") === "none" || e.target().style("display") === "none";
        e.style("display", hidden ? "none" : "element");
      });
    });
    renderTables();
  }
  (["showFailures", "silentOnly", "unaddressedOnly"] as const).forEach((k) =>
    on(ui[k], "change", applyFilters),
  );
  refAll(".pill").forEach((p) =>
    on(p, "click", () => {
      const sev = (p as HTMLElement).dataset.sev as string;
      if (activeSev.has(sev)) {
        activeSev.delete(sev);
        p.classList.remove("on");
      } else {
        activeSev.add(sev);
        p.classList.add("on");
      }
      applyFilters();
    }),
  );

  // grouped (compound boxes) <-> flat (clean flow) — re-layouts
  function setGrouped(grouped: boolean): void {
    cy.nodes().forEach((n) => {
      if (n.data("isGroup")) return;
      const g = n.data("grp") as string | null;
      if (g) n.move({ parent: grouped ? g : null });
    });
    cy.nodes('[isGroup="yes"]').style("display", grouped ? "element" : "none");
    cy.layout(LAYOUT).run();
    cy.fit(undefined, 40);
  }
  on(ref("showBoxes"), "change", (e) =>
    setGrouped((e.target as HTMLInputElement).checked),
  );

  renderTables();
  cy.fit(undefined, 40);

  let destroyed = false;
  return {
    cy,
    destroy(): void {
      if (destroyed) return;
      destroyed = true;
      clearTimeout(toastTimer);
      cleanups.forEach((fn) => fn());
      if (!cy.destroyed()) cy.destroy();
      el.innerHTML = "";
      el.classList.remove("snag-root");
    },
  };
}

// Re-export the types a host may want to annotate against.
export type { Edge, Node, RenderNode, MapInput };
export { severityBand };
