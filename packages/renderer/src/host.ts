// The browser entry for the `snag view` viewer. This module runs IN THE
// BROWSER (it is bundled by buildHostBundle into a self-contained script the
// CLI server serves). It locates the mount container, reads the map endpoint
// from its data attribute, fetches the committed failure-map/v1 document, and
// calls mount(el, mapDoc) — the shared RENDER core. Read-only: it only GETs the
// map; there is no verdict write-back here (that is #31).
//
// Kept tiny on purpose: all the rendering lives in mount(); this is just the
// fetch-then-mount glue that turns a served map into a live viewer.

import { mount } from "./mount.js";
import { HOST_MOUNT_ID, HOST_DEFAULT_MAP_ENDPOINT } from "./host-page.js";

/** Fetch the map document, then mount the viewer. Browser-only. */
export async function bootHost(): Promise<void> {
  const el = document.getElementById(HOST_MOUNT_ID);
  if (!el) return;
  const endpoint = el.dataset.mapEndpoint ?? HOST_DEFAULT_MAP_ENDPOINT;
  try {
    const res = await fetch(endpoint);
    if (!res.ok) {
      throw new Error(`map request failed: ${res.status} ${res.statusText}`);
    }
    const mapDoc = await res.json();
    mount(el, mapDoc);
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    // textContent (not innerHTML) so an error message can't inject markup/script.
    const notice = document.createElement("div");
    notice.className = "snag-loading";
    notice.textContent = `Could not load Snag Map: ${message}`;
    el.replaceChildren(notice);
  }
}

// Auto-boot when loaded as a script in the page.
if (typeof document !== "undefined") {
  void bootHost();
}
