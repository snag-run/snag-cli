import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import {
  readdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  rmSync,
  existsSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import escapeHtml from "escape-html";
import { hasSymlinkWithin } from "../path-guard.js";
import {
  buildHostBundle,
  hostPage,
  HOST_BUNDLE_PATH,
  RENDERER_VERSION,
} from "@snag-run/renderer";

// `snag view` — a local, read-only Snag Map viewer server (#30). It serves the
// committed `.snag/maps/*.json` documents and a host page that mounts
// @snag-run/renderer's mount() in the browser, so the builder can open and read a
// Snag Map visually instead of the raw JSON.
//
// Read-only by construction: only GET routes exist; there is no verdict
// write-back endpoint (that is #31). The committed map is located on disk, the
// browser entry is bundled by @snag-run/renderer (buildHostBundle), and mount()
// runs entirely in the browser against the fetched map.
//
// The request handling (handleViewRequest) and map discovery (listMaps /
// resolveMap) are pure seams: tested with a fake filesystem + injected bundle,
// no real browser and no esbuild. runView wires them onto Node's http server.

/** Where committed Snag Maps live, relative to the repo root (matches #29). */
export const MAPS_DIR = ".snag/maps";

/** The browser entry path the host page loads the bundle from. */
const BUNDLE_ROUTE = HOST_BUNDLE_PATH;

/** Recursively list committed maps as repo-relative POSIX `.json` paths. */
export function listMaps(root: string): string[] {
  const base = join(root, MAPS_DIR);
  if (!existsSync(base)) return [];
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) walk(abs);
      else if (entry.isFile() && entry.name.endsWith(".json")) {
        out.push(relative(root, abs).split(sep).join("/"));
      }
    }
  };
  walk(base);
  return out;
}

/**
 * Resolve a requested map (a repo-relative `.snag/maps/...` path, or a path
 * relative to the maps dir) to an absolute file, or null if it does not exist
 * or escapes the maps dir. The confinement check is the read-only server's
 * guard against path traversal — only committed maps are ever served.
 */
export function resolveMap(root: string, requested: string): string | null {
  const mapsBase = resolve(root, MAPS_DIR);
  const cleaned = requested.replace(/^\.\/+/, "");
  // Accept both `.snag/maps/foo.json` and `foo.json` (relative to the maps dir).
  const withinMaps = cleaned.startsWith(`${MAPS_DIR}/`)
    ? cleaned.slice(`${MAPS_DIR}/`.length)
    : cleaned;
  const abs = resolve(mapsBase, withinMaps);
  const rel = relative(mapsBase, abs);
  if (rel.startsWith("..") || isAbsolute(rel)) return null;
  // Reject any symlink in the maps tree (#162): a committed map is never
  // legitimately a symlink, and one could redirect this read to an arbitrary
  // file. Boundary is the repo root, so `.snag`/`.snag/maps` themselves being a
  // symlink is caught too (#164). Checked before existence so none is ever served.
  if (hasSymlinkWithin(root, abs)) return null;
  if (!existsSync(abs) || !statSync(abs).isFile()) return null;
  return abs;
}

export interface ViewRequest {
  method: string;
  url: string;
}

export interface ViewResponse {
  status: number;
  contentType: string;
  body: string;
}

export interface HandleViewDeps {
  /** Repo root the committed maps are read from. */
  root: string;
  /** The bundled browser entry served at /snag.js (injected for tests). */
  bundle: string;
}

function json(status: number, value: unknown): ViewResponse {
  return {
    status,
    contentType: "application/json; charset=utf-8",
    body: JSON.stringify(value),
  };
}

function indexPage(maps: string[]): string {
  const items = maps.length
    ? maps
        .map(
          (m) =>
            `<li><a href="/?path=${encodeURIComponent(m)}">${escapeHtml(m)}</a></li>`,
        )
        .join("\n")
    : "<li class=empty>No committed maps yet — run <code>snag map &lt;file&gt;</code> first.</li>";
  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8" /><title>Snag Maps</title>
<style>
  body { background:#0d1117; color:#e6edf3; font:14px/1.6 ui-sans-serif,-apple-system,"Segoe UI",Roboto,sans-serif; padding:32px; }
  h1 { font-size:18px; } a { color:#58a6ff; text-decoration:none; } a:hover { text-decoration:underline; }
  li { margin:4px 0; } code { color:#8b949e; } .empty { color:#8b949e; list-style:none; }
</style></head>
<body>
<h1>Snag Maps <small style="color:#8b949e;font-weight:400">— ${MAPS_DIR}</small></h1>
<ul>
${items}
</ul>
</body>
</html>
`;
}

/**
 * The pure read-only request handler: given a method + url and the deps, return
 * the response. Only GET is allowed; non-GET is 405. No route mutates anything.
 */
export async function handleViewRequest(
  req: ViewRequest,
  deps: HandleViewDeps,
): Promise<ViewResponse> {
  if (req.method !== "GET") {
    return { status: 405, contentType: "text/plain; charset=utf-8", body: "Method Not Allowed" };
  }

  const url = new URL(req.url, "http://localhost");
  const path = url.pathname;

  if (path === BUNDLE_ROUTE) {
    return {
      status: 200,
      contentType: "text/javascript; charset=utf-8",
      body: deps.bundle,
    };
  }

  if (path === "/api/maps") {
    return json(200, { maps: listMaps(deps.root) });
  }

  if (path === "/api/map") {
    const requested = url.searchParams.get("path");
    if (!requested) return json(400, { error: "missing ?path=" });
    const abs = resolveMap(deps.root, requested);
    if (!abs) return json(404, { error: "map not found" });
    return {
      status: 200,
      contentType: "application/json; charset=utf-8",
      body: readFileSync(abs, "utf8"),
    };
  }

  if (path === "/") {
    const requested = url.searchParams.get("path");
    if (!requested) {
      return { status: 200, contentType: "text/html; charset=utf-8", body: indexPage(listMaps(deps.root)) };
    }
    const abs = resolveMap(deps.root, requested);
    if (!abs) {
      return { status: 404, contentType: "text/html; charset=utf-8", body: "<h1>Map not found</h1>" };
    }
    const title = titleOf(abs) ?? requested;
    const rel = relative(deps.root, abs).split(sep).join("/");
    const html = hostPage({
      title,
      mapEndpoint: `/api/map?path=${encodeURIComponent(rel)}`,
    });
    return { status: 200, contentType: "text/html; charset=utf-8", body: html };
  }

  return { status: 404, contentType: "text/plain; charset=utf-8", body: "Not Found" };
}

/** Best-effort subject title from a committed map, for the page <title>. */
function titleOf(absMapPath: string): string | undefined {
  try {
    const doc = JSON.parse(readFileSync(absMapPath, "utf8")) as {
      subject?: { title?: string };
    };
    return doc.subject?.title;
  } catch {
    return undefined;
  }
}

/**
 * Default port for `snag view` — "SNAG" on a phone keypad (s-n-a-g → 7-6-2-4).
 * Stable and memorable, and clear of the 4000–4999 band the Phoenix dev server
 * + LiveDebugger claim per worktree (see docs/WORKTREES.md), so the viewer never
 * fights the backend.
 */
export const DEFAULT_VIEW_PORT = 7624;

/** How many ports to probe upward from the preferred one before giving up. */
const PORT_PROBE_LIMIT = 20;

export interface RunViewDeps {
  cwd?: string;
  log?: (message: string) => void;
  error?: (message: string) => void;
  /** Preferred port. Omit to let the OS pick a free ephemeral port (tests). */
  port?: number;
  /**
   * When the preferred port is taken, scan upward to the next free port instead
   * of failing. Used for the auto-selected default; an explicitly-requested port
   * fails loudly instead (don't silently move a port the user named).
   */
  walkUpOnConflict?: boolean;
  /** Injectable bundle builder (default: @snag-run/renderer buildHostBundle). */
  buildBundle?: () => Promise<string>;
  /**
   * Directory the version-keyed bundle cache file lives in (#130). Defaults to
   * the OS temp dir; injected for tests so they never touch the real cache.
   */
  cacheDir?: string;
  /**
   * The renderer version the cache is keyed by (default: @snag-run/renderer's own
   * version). Injected for tests to exercise hit/miss without a version bump.
   */
  rendererVersion?: string;
}

/**
 * The browser bundle is static per renderer version (it carries no map data —
 * the map is fetched at runtime), so we cache it to one version-keyed file and
 * reuse it across `snag view` invocations to skip esbuild's ~hundreds-of-ms
 * startup cost (#130). Invalidation is by version only: a new file name per
 * version, no content hashing or mtime checks. A read/write failure is never
 * fatal — we fall back to building in-process.
 */
export function hostBundleCachePath(cacheDir: string, version: string): string {
  return join(cacheDir, `snag-host-bundle-${version}.js`);
}

/**
 * Sanity-check that a cached file is actually the built browser bundle, not a
 * placeholder or otherwise wrong-content file.
 *
 * The cache is keyed only by renderer version — no content hash — so any file
 * sitting at the version path is otherwise served verbatim. If that file is
 * garbage (a leftover test fixture, a stray write, an empty file), the browser
 * loads a no-op /snag.js and the viewer hangs forever on "Loading Snag Map…"
 * with no error. The real bundle is a minified esbuild IIFE, so it always opens
 * with the IIFE preamble; a placeholder/comment/empty file never does. (A
 * torn write can't reach here — the bundle lands via an atomic temp+rename — so
 * a valid prefix is enough; we are guarding wrong content, not partial content.)
 */
export function looksLikeHostBundle(content: string): boolean {
  return /^\s*(?:"use strict";\s*)?\(\(\)\s*=>\s*\{/.test(content);
}

/**
 * Return the host bundle for `version`, reusing the cached file if present and
 * otherwise building via `build()` and writing the cache. Pure over its deps
 * (cacheDir/version/build) so it is tested with a temp dir + a spy builder.
 */
export async function cachedHostBundle(
  cacheDir: string,
  version: string,
  build: () => Promise<string>,
): Promise<string> {
  const cacheFile = hostBundleCachePath(cacheDir, version);
  try {
    if (existsSync(cacheFile)) {
      const cached = readFileSync(cacheFile, "utf8");
      // Only trust a cached file that looks like the real bundle. A corrupt or
      // poisoned cache (wrong content at the version path) is dropped here and
      // rebuilt below, then overwritten — so a bad cache self-heals on the next
      // run instead of serving a broken viewer indefinitely.
      if (looksLikeHostBundle(cached)) return cached;
    }
  } catch {
    // Unreadable cache — fall through and rebuild.
  }
  const bundle = await build();
  // Write to a sibling temp file then rename into place: rename is atomic on a
  // single filesystem, so a crash mid-write can never leave a truncated bundle
  // that later runs would read back and serve. Best-effort throughout — an
  // unwritable temp dir must not break the view.
  const tmpFile = `${cacheFile}.${process.pid}.tmp`;
  try {
    writeFileSync(tmpFile, bundle, "utf8");
    renameSync(tmpFile, cacheFile);
  } catch {
    try {
      rmSync(tmpFile, { force: true });
    } catch {
      // Nothing more we can do; the temp file (if any) is harmless.
    }
  }
  return bundle;
}

/** Bind `server` once to `port`, resolving the actual bound port or rejecting. */
function bindOnce(
  server: ReturnType<typeof createServer>,
  host: string,
  port: number,
): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const onError = (err: Error): void => {
      server.removeListener("listening", onListening);
      reject(err);
    };
    const onListening = (): void => {
      server.removeListener("error", onError);
      const addr = server.address();
      resolve(addr && typeof addr === "object" ? addr.port : port);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });
}

/**
 * Bind the viewer server, resolving the port actually used. With `port`
 * omitted, an OS-assigned ephemeral port is used. With `walkUp`, a taken port
 * scans upward to the next free one; otherwise a clash is a clear, fatal error.
 *
 * In practice `walkUp` is only ever passed for the hardcoded
 * {@link DEFAULT_VIEW_PORT} (an explicitly-requested port fails loudly instead),
 * so the probe range stays well clear of 65535 — but we still clamp so a future
 * caller passing a high port can't ask Node to bind an out-of-range port.
 */
async function listenResolvingPort(
  server: ReturnType<typeof createServer>,
  host: string,
  port: number | undefined,
  walkUp: boolean,
): Promise<number> {
  if (port === undefined) return bindOnce(server, host, 0);
  if (!walkUp) {
    try {
      return await bindOnce(server, host, port);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EADDRINUSE") {
        throw new Error(
          `port ${port} is already in use — pick another with --port or SNAG_VIEW_PORT, or omit it to auto-select`,
          { cause: err },
        );
      }
      throw err;
    }
  }
  const last = Math.min(port + PORT_PROBE_LIMIT - 1, 65535);
  for (let p = port; p <= last; p++) {
    try {
      return await bindOnce(server, host, p);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EADDRINUSE") continue;
      throw err;
    }
  }
  throw new Error(`no free port found in ${port}..${last}`);
}

/**
 * Start the local read-only viewer server. Resolves once the server is
 * listening, returning the URL and a `close()` (so callers/tests can shut it
 * down). The process otherwise stays up serving until interrupted.
 */
export async function runView(
  mapArg: string | undefined,
  deps: RunViewDeps = {},
): Promise<{ url: string; close: () => Promise<void> }> {
  const root = deps.cwd ?? process.cwd();
  const log = deps.log ?? ((m: string) => console.log(m));
  const buildBundle = deps.buildBundle ?? buildHostBundle;
  const cacheDir = deps.cacheDir ?? tmpdir();
  const rendererVersion = deps.rendererVersion ?? RENDERER_VERSION;

  const bundle = await cachedHostBundle(cacheDir, rendererVersion, buildBundle);

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void handleViewRequest(
      { method: req.method ?? "GET", url: req.url ?? "/" },
      { root, bundle },
    )
      .then((out) => {
        res.writeHead(out.status, { "content-type": out.contentType });
        res.end(out.body);
      })
      .catch(() => {
        // Never let a handler rejection become an unhandled rejection / hung
        // request — respond 500 so the client always gets an answer.
        res.writeHead(500, { "content-type": "text/plain" });
        res.end("Internal Server Error\n");
      });
  });

  const port = await listenResolvingPort(
    server,
    "127.0.0.1",
    deps.port,
    deps.walkUpOnConflict ?? false,
  );

  // If a map was named, deep-link straight to its view; else the index.
  const suffix = mapArg ? `?path=${encodeURIComponent(toRelArg(root, mapArg))}` : "";
  const url = `http://127.0.0.1:${port}/${suffix}`;

  log(`snag view — serving committed Snag Maps (read-only)`);
  if (deps.port !== undefined && port !== deps.port) {
    log(`  (port ${deps.port} was busy — using ${port})`);
  }
  log(`  ${url}`);
  log(`  press Ctrl-C to stop`);

  return {
    url,
    close: () =>
      new Promise<void>((res) => server.close(() => res())),
  };
}

/** Normalize a CLI map argument to a maps-dir-relative path for the URL. */
function toRelArg(root: string, mapArg: string): string {
  const abs = isAbsolute(mapArg) ? mapArg : resolve(root, mapArg);
  const rel = relative(resolve(root, MAPS_DIR), abs);
  // If it points inside the maps dir, use the maps-relative form; otherwise
  // assume the user gave a maps-relative path already.
  if (!rel.startsWith("..") && !isAbsolute(rel)) return rel.split(sep).join("/");
  return mapArg.replace(/\\/g, "/").replace(new RegExp(`^${MAPS_DIR}/`), "");
}
