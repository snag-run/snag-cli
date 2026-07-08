// The viewer scaffold (CSS + DOM markup), lifted verbatim from the spike's
// <style> and <body> (spikes/failure-map/failure-map.html). mount() injects
// this into its host container so the CLI viewer and a future LiveView host
// render identically. Everything that was page-global in the spike (#app grid,
// header controls, #cy canvas, detail aside, FMEA table, footer legend, toast
// + prompt modal) is reproduced here scoped under the host element.

/** The spike's stylesheet, scoped to the host via a single root class. */
export const SCAFFOLD_CSS = `
.snag-root { --bg:#0d1117; --panel:#161b22; --panel-2:#1c2128; --border:#30363d;
  --text:#e6edf3; --muted:#8b949e; --accent:#58a6ff;
  --crit:#f85149; --high:#ff8c42; --med:#e3b341; --low:#8b949e; --ok:#3fb950;
  box-sizing:border-box; height:100%; background:var(--bg); color:var(--text);
  font:14px/1.5 ui-sans-serif,-apple-system,"Segoe UI",Roboto,sans-serif; }
.snag-root *, .snag-root *::before, .snag-root *::after { box-sizing:border-box; }
.snag-root .app { display:grid; grid-template-columns:1fr 340px;
  grid-template-rows:auto auto minmax(0,1fr) minmax(0,1fr) auto; height:100%; }
.snag-root header { grid-column:1 / -1; display:flex; align-items:center; gap:16px; flex-wrap:wrap;
  padding:10px 16px; border-bottom:1px solid var(--border); background:var(--panel); }
.snag-root header h1 { font-size:15px; margin:0; font-weight:600; }
.snag-root header h1 small { color:var(--muted); font-weight:400; }
.snag-root .controls { display:flex; gap:8px; align-items:center; flex-wrap:wrap; margin-left:auto; }
.snag-root .snag-toggle { display:inline-flex; align-items:center; gap:6px; padding:5px 10px; border:1px solid var(--border);
  border-radius:6px; background:var(--panel-2); cursor:pointer; user-select:none; font-size:12px; }
.snag-root .snag-toggle input { accent-color:var(--accent); margin:0; }
.snag-root .snag-toggle.go.active { background:#122117; border-color:var(--ok); color:#7ee787; }
.snag-root .sev-filter { display:inline-flex; gap:4px; align-items:center; }
.snag-root .pill { display:inline-flex; align-items:center; line-height:1; padding:5px 10px;
  border-radius:999px; border:1px solid var(--border); cursor:pointer;
  font-size:11px; font-weight:600; background:var(--panel-2); opacity:.45; }
.snag-root .pill.on { opacity:1; }
.snag-root .pill[data-sev="critical"] { color:var(--crit); border-color:var(--crit); }
.snag-root .pill[data-sev="high"]     { color:var(--high); border-color:var(--high); }
.snag-root .pill[data-sev="medium"]   { color:var(--med);  border-color:var(--med); }
.snag-root .pill[data-sev="low"]      { color:var(--low);  border-color:var(--low); }
.snag-root .cy { grid-column:1; grid-row:3; width:100%; height:100%; background:
  radial-gradient(circle at 20% 10%, #11161d 0%, var(--bg) 60%); }
.snag-root aside { grid-column:2; grid-row:3; border-left:1px solid var(--border); background:var(--panel);
  overflow-y:auto; padding:16px; }
.snag-root aside .empty { color:var(--muted); font-style:italic; margin-top:24px; }
.snag-root .node-title { font-size:16px; font-weight:650; margin:0 0 2px; }
.snag-root .kind-tag { display:inline-block; font-size:10px; letter-spacing:.04em; text-transform:uppercase;
  color:var(--muted); margin-bottom:14px; }
.snag-root .badges { display:flex; flex-wrap:wrap; gap:6px; margin-bottom:16px; }
.snag-root .snag-badge { display:inline-flex; align-items:center; line-height:1; font-size:11px; font-weight:600; padding:4px 8px; border-radius:6px; border:1px solid var(--border); white-space:nowrap; }
.snag-root .snag-badge.crit { color:var(--crit); border-color:var(--crit); background:#2d1416; }
.snag-root .snag-badge.high { color:var(--high); border-color:var(--high); background:#2a1c12; }
.snag-root .snag-badge.med  { color:var(--med);  border-color:var(--med);  background:#2a2410; }
.snag-root .snag-badge.low  { color:var(--low);  border-color:var(--low); }
.snag-root .snag-badge.silent  { color:#d2a8ff; border-color:#6e40c9; background:#1d162b; }
.snag-root .snag-badge.handled { color:var(--ok); border-color:var(--ok); background:#122117; }
.snag-root .snag-badge.unhandled { color:var(--crit); border-color:var(--crit); background:#2d1416; }
.snag-root .snag-badge.emergent { color:#d2a8ff; border-color:#6e40c9; background:#1d162b; }
.snag-root .field { margin-bottom:14px; }
.snag-root .field .snag-label { font-size:10px; text-transform:uppercase; letter-spacing:.05em; color:var(--muted); margin-bottom:3px; }
.snag-root .field .val { font-size:13px; }
.snag-root .field.fix { border-left:2px solid var(--ok); padding-left:10px; }
.snag-root .ref { font-family:ui-monospace,monospace; font-size:11px; color:var(--accent); }
.snag-root pre.cmd { background:var(--bg); border:1px solid var(--border); border-radius:6px; padding:10px;
  font-size:11px; overflow-x:auto; color:var(--text); }
.snag-root .cy-error { display:flex; align-items:center; justify-content:center; height:100%;
  color:var(--muted); font-style:italic; }
.snag-root .eff { font-size:10px; font-weight:700; text-transform:uppercase; letter-spacing:.03em;
  padding:2px 6px; border-radius:4px; border:1px solid var(--border); white-space:nowrap; }
.snag-root .eff-trivial { color:var(--ok);   border-color:var(--ok);   background:#122117; }
.snag-root .eff-small   { color:var(--accent); border-color:var(--accent); background:#0f2030; }
.snag-root .eff-medium  { color:var(--med);  border-color:var(--med);  background:#2a2410; }
.snag-root .eff-large   { color:var(--high); border-color:var(--high); background:#2a1c12; }
.snag-root .tablewrap { grid-column:1 / -1; grid-row:4; border-top:1px solid var(--border);
  background:var(--panel); display:flex; flex-direction:column; min-height:0; }
.snag-root .table-bar { display:flex; align-items:center; gap:14px; padding:0 16px;
  border-bottom:1px solid var(--border); font-size:12px; color:var(--muted); flex:0 0 auto; }
.snag-root .tabs { display:flex; gap:2px; }
.snag-root .tab { appearance:none; background:none; border:none; border-bottom:2px solid transparent;
  color:var(--muted); font:inherit; font-size:12px; font-weight:600; padding:9px 12px; cursor:pointer; }
.snag-root .tab:hover { color:var(--text); }
.snag-root .tab.active { color:var(--text); border-bottom-color:var(--accent); }
.snag-root .table-bar .count { margin-left:auto; }
.snag-root .table-bar .hint { color:#5b636d; }
.snag-root .table-scroll { overflow:auto; flex:1 1 auto; min-height:0; }
.snag-root .table-scroll[hidden] { display:none; }
.snag-root table { width:100%; border-collapse:collapse; font-size:12px; }
.snag-root thead th { position:sticky; top:0; z-index:1; background:var(--panel-2); text-align:left;
  padding:8px 12px; border-bottom:1px solid var(--border); cursor:pointer; user-select:none;
  white-space:nowrap; font-weight:600; color:var(--text); }
.snag-root thead th.ctr { text-align:center; }
.snag-root thead th:hover { color:var(--accent); }
.snag-root thead th .arrow { color:var(--accent); font-size:10px; margin-left:3px; }
.snag-root tbody td { padding:7px 12px; border-bottom:1px solid #21262d; vertical-align:top; }
.snag-root tbody td.ctr { text-align:center; font-size:13px; }
.snag-root tbody td.lbl { font-weight:600; white-space:nowrap; }
.snag-root tbody td.trig { color:var(--muted); max-width:460px; }
.snag-root tbody td.fix { max-width:600px; }
.snag-root tbody tr { cursor:pointer; }
.snag-root tbody tr:hover { background:#1b222b; }
.snag-root tbody tr.rowsel { background:#18324f; }
.snag-root tbody tr.addressed td.lbl { color:var(--muted); font-weight:500; }
.snag-root .dot-silent { color:#d2a8ff; } .snag-root .dot-emergent { color:#d2a8ff; }
.snag-root .dot-ok { color:var(--ok); } .snag-root .dot-no { color:var(--muted); }
.snag-root .status-open { color:var(--high); font-weight:600; }
.snag-root .status-done { color:var(--ok); }
.snag-root td.rpn { font-weight:700; font-variant-numeric:tabular-nums; }
.snag-root tr.brk td { background:#11161d; padding:10px 16px 12px 28px; cursor:default; }
.snag-root tr.brk:hover td { background:#11161d; }
.snag-root .scorebox { display:flex; flex-direction:column; gap:5px; max-width:360px; }
.snag-root .score { display:flex; align-items:center; gap:8px; font-size:11px; }
.snag-root .score-l { width:70px; color:var(--muted); text-transform:uppercase; letter-spacing:.04em; font-size:10px; }
.snag-root .pips { display:inline-flex; gap:3px; }
.snag-root .pip { width:16px; height:6px; border-radius:2px; background:#30363d; }
.snag-root .pip.on { background:var(--accent); }
.snag-root .score-v { color:var(--text); font-weight:600; font-size:11px; }
.snag-root .rpn-line { font-size:12px; color:var(--muted); margin-top:3px; }
.snag-root .rpn-line b { color:var(--text); font-size:15px; }
.snag-root .rpn-line .rpn-max { color:#5b636d; font-size:11px; }
.snag-root .field .scorebox { margin-top:6px; }
.snag-root .copybtn { appearance:none; cursor:pointer; font:inherit; font-size:11px; font-weight:600;
  color:var(--accent); background:var(--panel-2); border:1px solid var(--border); border-radius:6px; padding:5px 10px; white-space:nowrap; }
.snag-root .copybtn:hover { border-color:var(--accent); }
.snag-root .copybtn.mini { padding:2px 8px; }
.snag-root .copybtn.copied { color:var(--ok); border-color:var(--ok); }
.snag-root .panel-copy { margin-top:4px; display:flex; gap:8px; }
.snag-root .snag-toast { position:fixed; left:50%; bottom:28px; transform:translateX(-50%) translateY(10px);
  background:#1c2128; border:1px solid var(--ok); color:#7ee787; padding:8px 16px; border-radius:8px;
  font-size:13px; font-weight:600; opacity:0; transition:opacity .15s, transform .15s; pointer-events:none; z-index:50; }
.snag-root .snag-toast.show { opacity:1; transform:translateX(-50%) translateY(0); }
.snag-root .snag-modal { position:fixed; inset:0; background:rgba(0,0,0,.55); display:flex; align-items:center; justify-content:center; z-index:100; }
.snag-root .snag-modal[hidden] { display:none; }
.snag-root .modal-card { background:var(--panel); border:1px solid var(--border); border-radius:10px;
  width:min(720px,92vw); max-height:82vh; display:flex; flex-direction:column; box-shadow:0 12px 40px rgba(0,0,0,.5); }
.snag-root .modal-head { display:flex; align-items:center; gap:10px; padding:12px 16px; border-bottom:1px solid var(--border); font-weight:650; font-size:14px; }
.snag-root .modal-head .promptTitle { flex:1; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.snag-root .modal-x { appearance:none; background:none; border:none; color:var(--muted); font-size:16px; cursor:pointer; }
.snag-root .modal-x:hover { color:var(--text); }
.snag-root .modal-body { margin:0; padding:16px; overflow:auto; font-family:ui-monospace,monospace; font-size:12px;
  line-height:1.55; white-space:pre-wrap; color:var(--text); }
.snag-root .modal-actions { display:flex; align-items:center; gap:12px; padding:12px 16px; border-top:1px solid var(--border); }
.snag-root .modal-hint { color:#5b636d; font-size:11px; }
.snag-root footer { grid-column:1 / -1; grid-row:5; padding:6px 16px; border-top:1px solid var(--border);
  background:var(--panel); color:var(--muted); font-size:11px; display:flex; gap:18px; flex-wrap:wrap; }
.snag-root footer b { color:var(--text); font-weight:600; }
.snag-root .swatch { display:inline-block; width:10px; height:10px; border-radius:3px; vertical-align:middle; margin-right:4px; }
/* Map-status notice: degraded ("context may be incomplete") + soft-lint flags.
   Spans the full width below the header so a viewer can't miss that a map may
   be incomplete. Hidden (display:none) until mount() finds something to say. */
.snag-root .map-status { grid-column:1 / -1; padding:8px 16px; border-bottom:1px solid var(--border);
  background:#2a2410; color:var(--med); font-size:12px; display:none; flex-direction:column; gap:4px; }
.snag-root .map-status[data-shown="yes"] { display:flex; }
.snag-root .map-status.degraded { background:#2a1c12; color:#ffd9a8; border-bottom-color:var(--high); }
.snag-root .map-status .status-head { font-weight:600; display:flex; align-items:center; gap:6px; }
.snag-root .map-status ul { margin:0; padding-left:20px; }
.snag-root .map-status li { margin:1px 0; }
.snag-root .map-status code { color:inherit; opacity:.85; font-family:ui-monospace,monospace; font-size:11px; }
/* Provenance is hidden by default to keep map comparisons blind; revealable. */
.snag-root .provenance { color:var(--muted); font-size:11px; margin-top:2px; }
.snag-root .provenance summary { cursor:pointer; color:var(--muted); user-select:none; }
.snag-root .provenance summary:hover { color:var(--text); }
.snag-root .provenance .prov-grid { margin-top:6px; display:grid; grid-template-columns:auto 1fr; gap:2px 12px; }
.snag-root .provenance .prov-k { color:var(--muted); text-transform:uppercase; letter-spacing:.04em; font-size:10px; }
.snag-root .provenance .prov-v { font-family:ui-monospace,monospace; color:var(--text); }
`;

/** The spike's body markup, scoped under the host (ids -> classes/data-refs). */
export const SCAFFOLD_HTML = `
<div class="app">
  <header>
    <h1>Failure Map <small data-ref="subtitle"></small></h1>
    <div class="controls">
      <label class="snag-toggle"><input type="checkbox" data-ref="showBoxes" checked /> Grouped</label>
      <label class="snag-toggle"><input type="checkbox" data-ref="showFailures" checked /> Failure modes</label>
      <label class="snag-toggle"><input type="checkbox" data-ref="silentOnly" /> Silent only</label>
      <label class="snag-toggle go" data-ref="openWrap"><input type="checkbox" data-ref="unaddressedOnly" /> Unaddressed only</label>
      <span class="sev-filter">
        <span class="pill on" data-sev="critical">critical</span>
        <span class="pill on" data-sev="high">high</span>
        <span class="pill on" data-sev="medium">medium</span>
        <span class="pill on" data-sev="low">low</span>
      </span>
    </div>
  </header>

  <div class="map-status" data-ref="mapStatus" role="status" aria-live="polite"></div>

  <div class="cy" data-ref="cy"></div>

  <aside data-ref="panel">
    <p class="empty">Click a node (or a table row) to inspect it.<br/><br/>
      The <b>blue spine</b> is the happy path. Everything branching off is a failure mode —
      use the toggles to isolate the <b>silent</b> ones and the <b>unaddressed</b> ones.</p>
  </aside>

  <section class="tablewrap">
    <div class="table-bar">
      <div class="tabs">
        <button class="tab active" data-tab="modes">Failure modes</button>
        <button class="tab" data-tab="fixes">Suggested fixes</button>
      </div>
      <span class="count" data-ref="tcount">—</span>
      <button class="copybtn" data-ref="copyAll" title="Copy fix prompts for all shown failures">Copy all shown</button>
      <span class="hint">sort by column · click a row to locate · double-click for risk breakdown</span>
    </div>

    <div class="table-scroll" data-pane="modes">
      <table data-ref="modes-table">
        <thead><tr>
          <th data-key="rpn" class="ctr">RPN</th>
          <th data-key="severity" class="ctr">Severity</th>
          <th data-key="label">Failure mode</th>
          <th data-key="silent" class="ctr">Silent</th>
          <th data-key="handled" class="ctr">Addressed</th>
          <th data-key="reviewMiss" class="ctr" title="Correct on paper — emergent in the world">Emergent</th>
          <th data-key="trigger">Trigger</th>
          <th data-key="ref">Source</th>
        </tr></thead>
        <tbody></tbody>
      </table>
    </div>

    <div class="table-scroll" data-pane="fixes" hidden>
      <table data-ref="fixes-table">
        <thead><tr>
          <th data-key="rpn" class="ctr">RPN</th>
          <th data-key="severity" class="ctr">Severity</th>
          <th data-key="label">Failure mode</th>
          <th data-key="ref">Source</th>
          <th data-key="handled" class="ctr">Status</th>
          <th data-key="fixEffort" class="ctr">Effort</th>
          <th data-key="suggestedFix">Suggested fix</th>
          <th class="ctr">Prompt</th>
        </tr></thead>
        <tbody></tbody>
      </table>
    </div>
  </section>

  <footer>
    <span><span class="swatch" style="background:#2f81f7"></span><b>happy path</b></span>
    <span><span class="swatch" style="background:#f85149"></span>critical</span>
    <span><span class="swatch" style="background:#ff8c42"></span>high</span>
    <span><span class="swatch" style="background:#e3b341"></span>medium</span>
    <span><span class="swatch" style="background:#8b949e"></span>low</span>
    <span><span class="swatch" style="background:#56d364"></span>recovery</span>
    <span>dashed border = <b>silent</b></span>
  </footer>
</div>
<div class="snag-toast" data-ref="toast"></div>
<div class="snag-modal" data-ref="promptModal" hidden>
  <div class="modal-card" role="dialog" aria-modal="true">
    <div class="modal-head">
      <span class="promptTitle" data-ref="promptTitle">Fix prompt</span>
      <button class="modal-x" data-ref="promptClose" title="Close (Esc)">✕</button>
    </div>
    <pre class="modal-body" data-ref="promptText"></pre>
    <div class="modal-actions">
      <button class="copybtn" data-ref="promptCopy">📋 Copy prompt</button>
      <span class="modal-hint">paste into Cursor / Claude Code / Copilot · Esc to close</span>
    </div>
  </div>
</div>
`;
