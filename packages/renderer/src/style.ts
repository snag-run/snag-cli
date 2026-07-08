// Cytoscape style + layout, lifted verbatim from the spike
// (spikes/failure-map/failure-map.html) so the rendered Happy Path -> Failure
// Map keeps the same visual encoding: blue happy-path spine, severity-colored
// failure nodes, dashed border = silent, dashed component group boxes, dagre LR
// layout weighted toward the spine. (#114 removed the purple reviewWouldMiss
// underlay ring — the signal is unvalidated, so it's no longer a headline.)
//
// The only change from the spike: node failure color reads data('severity'),
// which now carries the DERIVED severity band (see elements.ts), not a
// categorical field off the document.

import type {
  Css,
  LayoutOptions,
  NodeSingular,
  StylesheetStyle,
} from "cytoscape";
import type { SeverityBand } from "@snag-run/core";

export const SEV_COLOR: Record<SeverityBand, string> = {
  critical: "#f85149",
  high: "#ff8c42",
  medium: "#e3b341",
  low: "#8b949e",
};

const severityColor = (ele: NodeSingular): string =>
  SEV_COLOR[ele.data("severity") as SeverityBand] ?? "#8b949e";

export const STYLE: StylesheetStyle[] = [
  {
    selector: "node",
    style: {
      label: "data(label)",
      "text-wrap": "wrap",
      "text-valign": "center",
      "text-halign": "center",
      color: "#e6edf3",
      "font-size": 11,
      "font-weight": 600,
      width: "label",
      height: "label",
      padding: "12px",
      "border-width": 2,
      "text-max-width": "150px",
    } as Css.Node,
  },
  {
    selector: 'node[isGroup="yes"]',
    style: {
      shape: "round-rectangle",
      "background-color": "#3d4450",
      "background-opacity": 0.08,
      "border-width": 1,
      "border-style": "dashed",
      "border-color": "#586069",
      label: "data(label)",
      "text-valign": "top",
      "text-halign": "center",
      "text-margin-y": -6,
      color: "#8b949e",
      "font-size": 11,
      "font-weight": 700,
      "text-transform": "uppercase",
      "text-max-width": "400px",
      padding: "22px",
    } as Css.Node,
  },
  {
    selector: 'node[kind="step"]',
    style: {
      shape: "round-rectangle",
      "background-color": "#16263f",
      "border-color": "#2f81f7",
    } as Css.Node,
  },
  {
    selector: 'node[kind="terminal"]',
    style: {
      shape: "round-rectangle",
      "background-color": "#122117",
      "border-color": "#3fb950",
      color: "#7ee787",
      "font-size": 13,
    } as Css.Node,
  },
  {
    selector: 'node[kind="decision"]',
    style: {
      shape: "diamond",
      "background-color": "#2a2410",
      "border-color": "#e3b341",
      "text-max-width": "110px",
      padding: "18px",
    } as Css.Node,
  },
  {
    selector: 'node[kind="recovery"]',
    style: {
      shape: "round-rectangle",
      "background-color": "#102619",
      "border-color": "#56d364",
      color: "#7ee787",
    } as Css.Node,
  },
  {
    selector: 'node[kind="failure"]',
    style: {
      shape: "round-rectangle",
      "background-color": "#1b1014",
      "border-color": severityColor,
    } as Css.Node,
  },
  {
    selector: 'node[kind="failure"][isSilent="yes"]',
    style: { "border-style": "dashed" } as Css.Node,
  },
  {
    selector: "edge",
    style: {
      "curve-style": "bezier",
      "target-arrow-shape": "triangle",
      width: 2,
      label: "data(elabel)",
      "font-size": 9,
      color: "#8b949e",
      "text-background-color": "#0d1117",
      "text-background-opacity": 1,
      "text-background-padding": "2px",
    } as Css.Edge,
  },
  {
    selector: 'edge[etype="happy"]',
    style: {
      "line-color": "#2f81f7",
      "target-arrow-color": "#2f81f7",
      width: 3,
    } as Css.Edge,
  },
  {
    selector: 'edge[etype="branch"]',
    style: {
      "line-color": "#6e7681",
      "target-arrow-color": "#6e7681",
      "line-style": "dotted",
    } as Css.Edge,
  },
  {
    selector: 'edge[etype="recovery"]',
    style: {
      "line-color": "#56d364",
      "target-arrow-color": "#56d364",
      "line-style": "dashed",
    } as Css.Edge,
  },
  {
    selector: 'edge[etype="failure"]',
    style: {
      "line-color": "#6e3a3a",
      "target-arrow-color": "#6e3a3a",
      "line-style": "dashed",
    } as Css.Edge,
  },
  {
    selector: "node.selected",
    style: { "border-width": 4 } as Css.Node,
  },
];

export const LAYOUT: LayoutOptions = {
  name: "dagre",
  // dagre-specific options are passed through untyped by cytoscape-dagre.
  rankDir: "LR",
  nodeSep: 28,
  rankSep: 80,
} as unknown as LayoutOptions;
