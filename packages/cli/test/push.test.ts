import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runPush, runPushCapability } from "../src/commands/push.js";

// A minimal committed map document. `snag push` never validates it — the backend
// reads the subject from the doc — so tests only need well-formed JSON.
const doc = {
  schema: "failure-map/v1",
  subject: { kind: "document", ref: "docs/spec.md", title: "Spec" },
  nodes: [],
  edges: [],
  meta: { generatedAt: "2026-07-05T00:00:00.000Z" },
};

// A `readCommittedFile` stub that mimics `git show HEAD:<path>` throwing when the
// path isn't tracked in HEAD (the "no committed map" case).
const notCommitted = async () => {
  throw new Error("fatal: path does not exist in HEAD");
};

function captureSinks() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    log: (m: string) => out.push(m),
    error: (m: string) => err.push(m),
  };
}

/** A `fetch` stub returning a canned Response, recording the last call. */
function stubFetch(status: number, body: unknown) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fn = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
  return { fn, calls };
}

describe("runPush", () => {
  it("pushes the subject's committed flat file and prints the snapshot id/URL (exit 0)", async () => {
    const { out, err, log, error } = captureSinks();
    const { fn, calls } = stubFetch(201, { id: "snap-123" });

    const code = await runPush("docs/spec.md", {
      env: { SNAG_API_KEY: "snag_test_key" },
      // One canonical flat file per subject — read exactly that path from HEAD.
      readCommittedFile: async (p) => {
        expect(p).toBe(".snag/maps/docs/spec.json");
        return JSON.stringify(doc);
      },
      fetch: fn,
      log,
      error,
    });

    expect(code).toBe(0);
    expect(err).toHaveLength(0);

    // Correct (versioned) endpoint on the prod-https default, bearer auth, and
    // the doc wrapped in { map }.
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://snag.run/api/v1/snapshots");
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer snag_test_key");
    const sentBody = String(calls[0]?.init.body);
    expect(JSON.parse(sentBody)).toEqual({ map: doc });

    // The Idempotency-Key is sha256-hex over the EXACT bytes sent — the backend
    // recomputes it over the received body to dedupe + tamper-check (#351).
    expect(headers["idempotency-key"]).toBe(
      createHash("sha256").update(sentBody, "utf8").digest("hex"),
    );

    const printed = out.join("\n");
    expect(printed).toContain("snap-123");
    expect(printed).toContain("https://snag.run/snapshots/snap-123");
  });

  it("reports a deduped retry (200 already_exists) distinctly from a fresh push", async () => {
    const { out, err, log, error } = captureSinks();
    const { fn } = stubFetch(200, { id: "snap-123", status: "already_exists" });

    const code = await runPush("docs/spec.md", {
      env: { SNAG_API_KEY: "snag_test_key" },
      readCommittedFile: async () => JSON.stringify(doc),
      fetch: fn,
      log,
      error,
    });

    expect(code).toBe(0);
    expect(err).toHaveLength(0);
    const printed = out.join("\n");
    expect(printed).toMatch(/deduplicated/i);
    expect(printed).toContain("snap-123");
  });

  it("honours SNAG_BACKEND_URL and strips a trailing slash", async () => {
    const { out, log, error } = captureSinks();
    const { fn, calls } = stubFetch(201, { id: "s1" });

    const code = await runPush("src/auth.ts", {
      env: { SNAG_API_KEY: "snag_k", SNAG_BACKEND_URL: "https://snag.example/" },
      readCommittedFile: async () => JSON.stringify(doc),
      fetch: fn,
      log,
      error,
    });

    expect(code).toBe(0);
    expect(calls[0]?.url).toBe("https://snag.example/api/v1/snapshots");
    expect(out.join("\n")).toContain("https://snag.example/snapshots/s1");
  });

  it("errors without SNAG_API_KEY and never hits the network (exit 1)", async () => {
    const { err, log, error } = captureSinks();
    const fetchSpy = vi.fn();

    const code = await runPush("docs/spec.md", {
      env: {},
      fetch: fetchSpy as unknown as typeof fetch,
      log,
      error,
    });

    expect(code).toBe(1);
    expect(err.join("\n")).toContain("SNAG_API_KEY");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("errors when no committed map exists for the subject (exit 1)", async () => {
    const { err, log, error } = captureSinks();
    const fetchSpy = vi.fn();

    const code = await runPush("docs/spec.md", {
      env: { SNAG_API_KEY: "snag_k" },
      readCommittedFile: notCommitted,
      fetch: fetchSpy as unknown as typeof fetch,
      log,
      error,
    });

    expect(code).toBe(1);
    expect(err.join("\n")).toContain("No committed map");
    expect(err.join("\n")).toContain(".snag/maps/docs/spec.json");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("surfaces a 401 as an auth error (exit 1)", async () => {
    const { err, log, error } = captureSinks();
    const { fn } = stubFetch(401, { error: "Unauthorized" });

    const code = await runPush("docs/spec.md", {
      env: { SNAG_API_KEY: "snag_bad" },
      readCommittedFile: async () => JSON.stringify(doc),
      fetch: fn,
      log,
      error,
    });

    expect(code).toBe(1);
    expect(err.join("\n")).toContain("401");
    expect(err.join("\n")).toContain("SNAG_API_KEY");
  });

  it("requires a subject argument (exit 1)", async () => {
    const { err, log, error } = captureSinks();
    const code = await runPush(undefined, { env: { SNAG_API_KEY: "snag_k" }, log, error });
    expect(code).toBe(1);
    expect(err.join("\n")).toContain("usage: snag push");
  });

  it("treats an empty SNAG_BACKEND_URL as unset and falls back to the default", async () => {
    const { out, log, error } = captureSinks();
    const { fn, calls } = stubFetch(201, { id: "s1" });

    const code = await runPush("docs/spec.md", {
      env: { SNAG_API_KEY: "snag_k", SNAG_BACKEND_URL: "" },
      readCommittedFile: async () => JSON.stringify(doc),
      fetch: fn,
      log,
      error,
    });

    expect(code).toBe(0);
    // Empty override falls back to the prod-https default (versioned path).
    expect(calls[0]?.url).toBe("https://snag.run/api/v1/snapshots");
    expect(out.join("\n")).toContain("https://snag.run/snapshots/s1");
  });

  it("refuses to send the bearer over plaintext HTTP to a remote host (exit 1, no request)", async () => {
    const { err, log, error } = captureSinks();
    const fetchSpy = vi.fn();

    const code = await runPush("docs/spec.md", {
      env: { SNAG_API_KEY: "snag_k", SNAG_BACKEND_URL: "http://backend.internal:4000" },
      readCommittedFile: async () => JSON.stringify(doc),
      fetch: fetchSpy as unknown as typeof fetch,
      log,
      error,
    });

    expect(code).toBe(1);
    expect(err.join("\n")).toMatch(/refusing to send/i);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("SNAG_ALLOW_HTTP downgrades remote-http to a warning and sends", async () => {
    const { err, log, error } = captureSinks();
    const { fn, calls } = stubFetch(201, { id: "s1" });

    const code = await runPush("docs/spec.md", {
      env: {
        SNAG_API_KEY: "snag_k",
        SNAG_BACKEND_URL: "http://backend.internal:4000",
        SNAG_ALLOW_HTTP: "1",
      },
      readCommittedFile: async () => JSON.stringify(doc),
      fetch: fn,
      log,
      error,
    });

    expect(code).toBe(0);
    expect(err.join("\n")).toMatch(/plaintext HTTP/i);
    expect(calls[0]?.url).toBe("http://backend.internal:4000/api/v1/snapshots");
  });

  it("the --insecure opt-out (deps.allowHttp) downgrades remote-http to a warning and sends", async () => {
    const { err, log, error } = captureSinks();
    const { fn, calls } = stubFetch(201, { id: "s1" });

    const code = await runPush("docs/spec.md", {
      env: { SNAG_API_KEY: "snag_k", SNAG_BACKEND_URL: "http://backend.internal:4000" },
      allowHttp: true,
      readCommittedFile: async () => JSON.stringify(doc),
      fetch: fn,
      log,
      error,
    });

    expect(code).toBe(0);
    expect(err.join("\n")).toMatch(/plaintext HTTP/i);
    expect(calls).toHaveLength(1);
  });

  it("does not warn or block a loopback http backend", async () => {
    const { err, log, error } = captureSinks();
    const { fn } = stubFetch(201, { id: "s1" });

    const code = await runPush("docs/spec.md", {
      env: { SNAG_API_KEY: "snag_k", SNAG_BACKEND_URL: "http://127.0.0.1:4000" },
      readCommittedFile: async () => JSON.stringify(doc),
      fetch: fn,
      log,
      error,
    });

    expect(code).toBe(0);
    expect(err.join("\n")).not.toMatch(/plaintext HTTP|refusing/i);
  });
});

describe("runPushCapability", () => {
  // A capability map: its discovered `subject.ref` is a file set, deliberately
  // different from the stable key push sends.
  const capabilityDoc = {
    schema: "failure-map/v1",
    subject: {
      kind: "capability",
      title: "User Authentication",
      ref: "src/login.ts, src/session.ts",
    },
    nodes: [],
    edges: [],
    meta: { generatedAt: "2026-07-05T00:00:00.000Z" },
  };

  it("resolves from the reserved namespace and sends the stable key as subject_ref", async () => {
    const { out, err, log, error } = captureSinks();
    const { fn, calls } = stubFetch(201, { id: "cap-1", status: "created" });
    const seenFiles: string[] = [];

    const code = await runPushCapability("User Authentication", {
      env: { SNAG_API_KEY: "snag_k" },
      readCommittedFile: async (p) => {
        seenFiles.push(p);
        return JSON.stringify(capabilityDoc);
      },
      fetch: fn,
      log,
      error,
    });

    expect(code).toBe(0);
    expect(err).toHaveLength(0);
    // Read from the reserved capability namespace as one flat file (slug of the
    // name), not a flat source path.
    expect(seenFiles).toEqual([".snag/maps/@capability/user-authentication.json"]);

    // Body carries the stable key as an explicit subject_ref (so the backend
    // groups by name, not the varying discovered ref), and the Idempotency-Key
    // hashes the exact bytes sent.
    const sentBody = String(calls[0]?.init.body);
    const parsed = JSON.parse(sentBody) as { map: unknown; subject_ref: string };
    expect(parsed.subject_ref).toBe("@capability/user-authentication");
    expect(parsed.map).toEqual(capabilityDoc);
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers["idempotency-key"]).toBe(
      createHash("sha256").update(sentBody, "utf8").digest("hex"),
    );
    expect(out.join("\n")).toContain("cap-1");
  });

  it("errors on a missing/blank name, never hitting the network (exit 1)", async () => {
    const { err, log, error } = captureSinks();
    const fetchSpy = vi.fn();

    const code = await runPushCapability("  ", {
      env: { SNAG_API_KEY: "snag_k" },
      fetch: fetchSpy as unknown as typeof fetch,
      log,
      error,
    });

    expect(code).toBe(1);
    expect(err.join("\n")).toMatch(/usage: snag push capability/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("reports no committed map with a capability-specific remediation (exit 1)", async () => {
    const { err, log, error } = captureSinks();
    const fetchSpy = vi.fn();

    const code = await runPushCapability("User Authentication", {
      env: { SNAG_API_KEY: "snag_k" },
      readCommittedFile: notCommitted,
      fetch: fetchSpy as unknown as typeof fetch,
      log,
      error,
    });

    expect(code).toBe(1);
    expect(err.join("\n")).toContain('snag map capability "User Authentication"');
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

// Exercises the REAL git seam (default readCommittedFile) so committed-map
// resolution is tested against actual `git show HEAD:<path>`, not a stub — this
// is where the flat-file, git-first (HEAD-only) behavior lives.
describe("runPush — real git resolution", () => {
  let repo: string;

  const mapDoc = (title: string) =>
    JSON.stringify({
      schema: "failure-map/v1",
      subject: { kind: "module", ref: "src/auth", title },
      nodes: [],
      edges: [],
      meta: { generatedAt: "2026-07-01T00:00:00.000Z" },
    });

  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo });

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), "snag-push-git-"));
    git("init", "-q");
    git("config", "user.email", "t@e.com");
    git("config", "user.name", "t");
  });

  afterEach(() => rmSync(repo, { recursive: true, force: true }));

  it("reads the subject's own flat file, not a nested subject's (#368)", async () => {
    // Parent subject `src/auth` → `.snag/maps/src/auth.json`; a NESTED subject
    // `src/auth/login` → `.snag/maps/src/auth/login.json`. Distinct paths, so the
    // parent read can't accidentally pick up the nested subject's map.
    mkdirSync(join(repo, ".snag/maps/src/auth"), { recursive: true });
    writeFileSync(join(repo, ".snag/maps/src/auth.json"), mapDoc("AUTH-MODULE"));
    writeFileSync(join(repo, ".snag/maps/src/auth/login.json"), mapDoc("LOGIN-DOC"));
    git("add", "-A");
    git("commit", "-qm", "maps");

    const { fn, calls } = stubFetch(201, { id: "s1" });
    const code = await runPush("src/auth", {
      cwd: repo,
      env: { SNAG_API_KEY: "snag_k", SNAG_BACKEND_URL: "http://localhost:4000" },
      fetch: fn,
      log: () => {},
      error: () => {},
    });

    expect(code).toBe(0);
    const sent = JSON.parse(String(calls[0]?.init.body)) as { map: { subject: { title: string } } };
    expect(sent.map.subject.title).toBe("AUTH-MODULE");
  });

  it("resolves the committed map when run from a subdirectory (cwd != repo root)", async () => {
    mkdirSync(join(repo, ".snag/maps/docs"), { recursive: true });
    mkdirSync(join(repo, "packages/cli"), { recursive: true });
    writeFileSync(join(repo, ".snag/maps/docs/spec.json"), mapDoc("SPEC"));
    git("add", "-A");
    git("commit", "-qm", "maps");

    const { fn, calls } = stubFetch(201, { id: "s1" });
    const code = await runPush("docs/spec.md", {
      cwd: join(repo, "packages/cli"),
      env: { SNAG_API_KEY: "snag_k", SNAG_BACKEND_URL: "http://localhost:4000" },
      fetch: fn,
      log: () => {},
      error: () => {},
    });

    expect(code).toBe(0);
    expect(calls).toHaveLength(1);
  });

  it("pushes the committed bytes, not an uncommitted working-tree edit (git-first)", async () => {
    mkdirSync(join(repo, ".snag/maps/docs"), { recursive: true });
    writeFileSync(join(repo, ".snag/maps/docs/spec.json"), mapDoc("COMMITTED"));
    git("add", "-A");
    git("commit", "-qm", "maps");
    // Overwrite the one flat file in the working tree WITHOUT committing — push
    // must send the HEAD bytes, not this dirty edit.
    writeFileSync(join(repo, ".snag/maps/docs/spec.json"), mapDoc("UNCOMMITTED"));

    const { fn, calls } = stubFetch(201, { id: "s1" });
    const code = await runPush("docs/spec.md", {
      cwd: repo,
      env: { SNAG_API_KEY: "snag_k", SNAG_BACKEND_URL: "http://localhost:4000" },
      fetch: fn,
      log: () => {},
      error: () => {},
    });

    expect(code).toBe(0);
    const sent = JSON.parse(String(calls[0]?.init.body)) as { map: { subject: { title: string } } };
    expect(sent.map.subject.title).toBe("COMMITTED");
  });
});
