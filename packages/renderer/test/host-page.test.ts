import { describe, expect, it } from "vitest";
import { hostPage, HOST_MOUNT_ID, HOST_BUNDLE_PATH } from "../src/host-page.js";

// hostPage(opts) is the pure (DOM-free, server-safe) HTML shell the CLI's
// `snag view` server serves. It embeds nothing browser-specific itself — it
// references the bundled browser entry (HOST_BUNDLE_PATH) and the endpoint the
// browser fetches the committed map from. No cytoscape/mount import here, so
// the server can build the page without pulling the graph engine into Node.

describe("hostPage", () => {
  it("produces a full HTML document with the mount container", () => {
    const html = hostPage({ title: "Foo" });
    expect(html).toMatch(/^<!DOCTYPE html>/i);
    expect(html).toContain(`id="${HOST_MOUNT_ID}"`);
    expect(html).toContain("</html>");
  });

  it("references the bundled browser entry as a module script", () => {
    const html = hostPage({ title: "Foo" });
    expect(html).toContain(`src="${HOST_BUNDLE_PATH}"`);
  });

  it("puts the subject title in the document <title>", () => {
    const html = hostPage({ title: "Example design" });
    expect(html).toContain("<title>");
    expect(html).toContain("Example design");
  });

  it("escapes HTML-significant characters in the title (no injection)", () => {
    const html = hostPage({ title: "<script>alert(1)</script>" });
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;");
  });

  it("tells the browser entry where to fetch the map from", () => {
    const html = hostPage({ title: "Foo", mapEndpoint: "/api/map?path=foo.json" });
    expect(html).toContain("/api/map?path=foo.json");
  });

  it("renders the snag wordmark header linking home, with the map title", () => {
    const html = hostPage({ title: "Example design" });
    // The wordmark is the inlined brand SVG, linking back to the maps index
    // (matches the LiveView viewer). The SVG carries the accessible "snag." name.
    expect(html).toMatch(/<a[^>]*class="snag-mark"[^>]*href="\/"/);
    expect(html).toMatch(/class="snag-mark"[^>]*>\s*<svg[^>]*aria-label="snag\."/);
    // The title also appears in the header bar (not just the document <title>).
    expect(html).toMatch(/class="snag-bar-title"[^>]*>Example design</);
  });

  it("embeds the brand favicon as a self-contained data URI", () => {
    const html = hostPage({ title: "Foo" });
    // No external request: the `s` monogram is inlined as a data-URI SVG so the
    // offline viewer carries the brand favicon.
    expect(html).toMatch(/<link[^>]*rel="icon"[^>]*type="image\/svg\+xml"/);
    expect(html).toContain('href="data:image/svg+xml,');
  });

  it("keeps the header title escaped too (no injection via the bar)", () => {
    const html = hostPage({ title: "<img src=x onerror=alert(1)>" });
    expect(html).not.toContain("<img src=x onerror=alert(1)>");
    expect(html).toContain("&lt;img");
  });
});
