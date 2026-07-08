// The host HTML page for the browser viewer. Pure and server-safe: it builds
// the HTML shell the CLI's `snag view` (#30) serves, with no cytoscape/mount
// import, so the Node server can render the page without pulling the graph
// engine into the process. The shell does three things: hosts a mount
// container, tells the browser entry where to fetch the committed map from,
// and loads the bundled browser entry (host.ts, see buildHostBundle) which
// fetches that map and calls mount(el, mapDoc). Above the mount it renders a
// `snag` wordmark header — the inlined outlined wordmark SVG (brand-marks.ts)
// linking home, plus the map title — mirroring the LiveView viewer
// (MapLive.Show) so the standalone CLI viewer carries the same brand.
// The header is a sibling of the mount container, never inside it — mount()
// overwrites the container's innerHTML, so anything within would be wiped.

import escapeHtml from "escape-html";
import { WORDMARK_SVG, FAVICON_SVG } from "./brand-marks.js";

/** The element id the browser entry mounts the viewer into. */
export const HOST_MOUNT_ID = "snag-app";

/** The path the host page loads the bundled browser entry from. */
export const HOST_BUNDLE_PATH = "/snag.js";

/** Default endpoint the browser entry fetches the map document from. */
export const HOST_DEFAULT_MAP_ENDPOINT = "/api/map";

export interface HostPageOptions {
  /** Subject title shown in the document <title> (and the viewer header). */
  title?: string;
  /** Where the browser entry should fetch the map JSON from. */
  mapEndpoint?: string;
}

/**
 * The full HTML document the `snag view` server serves for a single map.
 *
 * Read-only by construction: the page only fetches and renders a map. The map
 * endpoint is handed to the browser entry via a data attribute (no inline map
 * JSON, so the same page works for any committed map).
 */
export function hostPage(options: HostPageOptions = {}): string {
  const title = options.title ?? "Snag Map";
  const mapEndpoint = options.mapEndpoint ?? HOST_DEFAULT_MAP_ENDPOINT;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)} — Snag Map</title>
<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,${encodeURIComponent(FAVICON_SVG)}" />
<style>
  html, body { margin: 0; height: 100%; background: #0d1117; }
  .snag-shell { display: flex; flex-direction: column; height: 100vh; }
  /* Wordmark header bar — mirrors the LiveView viewer (MapLive.Show) so the
     standalone CLI viewer carries the same snag brand and a link home. */
  .snag-bar { display: flex; align-items: center; gap: 12px; flex-wrap: wrap;
    padding: 10px 16px; border-bottom: 1px solid #30363d; background: #0d1117;
    font: 14px/1.5 ui-sans-serif, -apple-system, "Segoe UI", Roboto, sans-serif; }
  .snag-mark { display: inline-flex; align-items: center; }
  .snag-mark svg { display: block; height: 16px; width: auto; }
  .snag-mark:hover { opacity: 0.85; }
  .snag-bar-title { color: #8b949e; }
  #${HOST_MOUNT_ID} { flex: 1; min-height: 0; }
  .snag-loading { color: #8b949e; font: 14px/1.5 ui-sans-serif, -apple-system, "Segoe UI", Roboto, sans-serif;
    display: flex; align-items: center; justify-content: center; height: 100%; }
</style>
</head>
<body>
<div class="snag-shell">
  <header class="snag-bar">
    <a class="snag-mark" href="/">${WORDMARK_SVG}</a>
    <span class="snag-bar-title">${escapeHtml(title)}</span>
  </header>
  <div id="${HOST_MOUNT_ID}" data-map-endpoint="${escapeHtml(mapEndpoint)}">
    <div class="snag-loading">Loading Snag Map…</div>
  </div>
</div>
<script type="module" src="${HOST_BUNDLE_PATH}"></script>
</body>
</html>
`;
}
