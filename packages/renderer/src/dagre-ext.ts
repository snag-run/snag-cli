// cytoscape-dagre's own types don't line up with cytoscape's `Ext` shape. This
// thin wrapper is the single place that reconciles that — it re-exports the
// extension as a typed Cytoscape Ext so mount.ts can `cytoscape.use(dagreExt)`
// cleanly.
import type { Ext } from "cytoscape";
import dagre from "cytoscape-dagre";

export const dagreExt: Ext = dagre as Ext;
