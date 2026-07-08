import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runView } from "../src/commands/view.js";

// Exercise the port-resolution paths of runView against Node's real http
// server: occupy a port, then prove an explicit request fails loudly on the
// clash while the auto-default walks up to the next free port. The browser
// bundle is injected so esbuild never runs.

const FAKE_BUNDLE = "/* fake bundle */";

/** Occupy a free port and return it plus a closer. */
function occupy(): Promise<{ port: number; close: () => Promise<void> }> {
  const s = createServer();
  return new Promise((resolve) => {
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address();
      const port = addr && typeof addr === "object" ? addr.port : 0;
      resolve({ port, close: () => new Promise<void>((r) => s.close(() => r())) });
    });
  });
}

function portOf(url: string): number {
  return Number(new URL(url).port);
}

let root: string;
let viewer: { url: string; close: () => Promise<void> } | undefined;
let blocker: { port: number; close: () => Promise<void> } | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "snag-view-port-"));
});

afterEach(async () => {
  if (viewer) await viewer.close();
  if (blocker) await blocker.close();
  viewer = undefined;
  blocker = undefined;
  rmSync(root, { recursive: true, force: true });
});

describe("runView — port resolution", () => {
  it("binds the requested port when it is free", async () => {
    const free = await occupy();
    const wanted = free.port;
    await free.close(); // release so runView can claim it

    viewer = await runView(undefined, {
      cwd: root,
      log: () => {},
      port: wanted,
      buildBundle: async () => FAKE_BUNDLE,
      // Confine the bundle cache to this test's temp dir. Without it,
      // cachedHostBundle defaults to the shared OS tmpdir and writes the fake
      // bundle keyed by the live renderer version, poisoning real `snag view`
      // runs into a hung "Loading Snag Map…" (matches view-server.test.ts).
      cacheDir: root,
    });

    expect(portOf(viewer.url)).toBe(wanted);
  });

  it("fails loudly when an explicitly-requested port is taken", async () => {
    blocker = await occupy();

    await expect(
      runView(undefined, {
        cwd: root,
        log: () => {},
        port: blocker.port,
        walkUpOnConflict: false,
        buildBundle: async () => FAKE_BUNDLE,
        cacheDir: root,
      }),
    ).rejects.toThrow(/already in use/);
  });

  it("walks up to the next free port when the default is busy", async () => {
    blocker = await occupy();
    const logs: string[] = [];

    viewer = await runView(undefined, {
      cwd: root,
      log: (m) => logs.push(m),
      port: blocker.port,
      walkUpOnConflict: true,
      buildBundle: async () => FAKE_BUNDLE,
      cacheDir: root,
    });

    const used = portOf(viewer.url);
    expect(used).toBeGreaterThan(blocker.port);
    expect(used).toBeLessThanOrEqual(blocker.port + 20);
    expect(logs.join("\n")).toMatch(/was busy — using/);
  });
});
