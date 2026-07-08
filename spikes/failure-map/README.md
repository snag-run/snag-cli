# Failure Map — visualization spike

A throwaway, self-contained spike for snag's core deliverable: the **interactive Happy Path → Failure Map**. It renders a `failure-map/v1` JSON document as an interactive graph + FMEA tables. No app dependencies — plain HTML/CSS/JS with Cytoscape + dagre from a CDN.

## Run

`fetch()` is blocked under `file://`, so serve over HTTP:

```sh
cd spikes/failure-map
python3 -m http.server 8000
# then open http://localhost:8000/failure-map.html
```

`?data=<file>` selects the dataset (defaults to `failure-map.v1.json`).

## Files

- `failure-map.html` — the viewer (graph, tables, filters, fix-prompt copy/preview).
- `failure-map.schema.json` — the **`failure-map/v1`** contract (JSON Schema, draft 2020-12).
- `failure-map.v1.json` — sample data: an example **Runner Protocol v1** failure map.

## What it shows

- **Graph**: happy-path spine + branching failure modes. Color = severity; dashed border = silent; purple ring = "a review would miss this". **Grouped/flat** modes (component boxes via `group`).
- **Tables** (two tabs): *Failure modes* and *Suggested fixes*, sortable, default sort by **RPN**.
- **Filters**: failure modes on/off, silent only, unaddressed only, ⚠ review-would-miss, severity pills.
- **FMEA scoring**: RPN = severity × frequency × detection (each 1–5); double-click a row for the breakdown.
- **Fix prompts**: per-finding 👁 Preview / 📋 Copy of an agent-ready prompt (leads with `file:line` + flow step), plus "Copy all shown".

## The contract (failure-map/v1)

One JSON document drives three roles: an LLM **generates** it (structured output against the schema), a second agent **verifies** it, the viewer **renders** it. `failure` nodes require `severity`, `silent`, `handled`, `reviewWouldMiss`, `trigger`, `manifestation`, `suggestedFix`, and `scores {severity, frequency, detection}`; optional `fixEffort`, `sourceRef` (file:line or doc section), `group`.

## Status

Spike / prototype. The intended path is to port this into the snag Phoenix app (an Ash `Analysis` resource mirroring the schema, rendered in a LiveView via a Cytoscape `phx-hook`, fed by `ash_ai` from a PR diff). Related: the copy-fix-prompt feature is tracked in issue #18.
