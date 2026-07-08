// @snag-run/renderer — framework-agnostic Snag Map viewer (RENDER).
// The public surface is mount(el, mapDoc): given a DOM container and a
// failure-map/v1 document (or its { nodes, edges }), it renders the Cytoscape
// Happy Path -> Failure Map plus the FMEA tables/filters/fix-prompts. No view
// framework, no server, no CLI — the shared core the CLI's `snag view` and a
// future LiveView phx-hook both host. The pure document -> Cytoscape elements
// translation layer is exported for headless use.

export const RENDERER_PACKAGE = "@snag-run/renderer" as const;

export { RENDERER_VERSION } from "./version.js";

export { mount } from "./mount.js";
export type { MountHandle, MountInput, MountOptions } from "./mount.js";

// Engine symbols a host may want to annotate/derive against, surfaced through
// the renderer's public entry so hosts needn't also depend on @snag-run/engine.
export type { Edge, Node } from "./mount.js";
export { severityBand } from "./mount.js";

export {
  toElements,
  mapNode,
  failureRows,
  rpnOf,
} from "./elements.js";
export type { RenderNode, RenderElement, MapInput } from "./elements.js";

export { fixPrompt } from "./fix-prompt.js";
export { STYLE, LAYOUT, SEV_COLOR } from "./style.js";

// Browser host wiring for the CLI's `snag view` (#30): the HTML shell, the
// bundled browser entry, and the constants tying them together. The page is
// server-safe (no graph import); buildHostBundle bundles the browser entry.
export {
  hostPage,
  HOST_MOUNT_ID,
  HOST_BUNDLE_PATH,
  HOST_DEFAULT_MAP_ENDPOINT,
} from "./host-page.js";
export type { HostPageOptions } from "./host-page.js";
export { buildHostBundle } from "./host-bundle.js";
