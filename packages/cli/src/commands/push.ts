import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";

import { capabilitySubjectKey, mapFileFor } from "./map-store.js";

const execFileAsync = promisify(execFile);

// `snag push` — authenticate with a snag API key and send the COMMITTED
// map for a subject to the backend, which persists it as an owned Snapshot
// (POST /api/v1/snapshots). Two subject shapes:
//   - `snag push <path>`            — a path subject (document/module)
//   - `snag push capability "<name>"` — a capability, resolved from the reserved
//                                       `@capability/<slug>` namespace (ADR 0010)
//
// Git-first by design (backend-v1 PRD): the map is committed first, then pushed
// as a separate deliberate step. `snag map` writes one canonical flat file per
// subject at `.snag/maps/<subject-key>.json` (ADR 0010 Amendment, #368); push
// sends *that* file as committed in HEAD, so an uncommitted working-tree edit
// never leaks into the backend corpus and git stays the local timeline. v1 scope
// is document/module/capability; pull_request/PR subjects are deferred (and
// rejected by the backend).
//
// For a path subject the backend derives the grouping key from the document's own
// `subject.ref` (`{ "map": <doc> }`). A capability's `subject.ref` is a discovered
// file set that varies run-to-run, so push instead sends the stable key as an
// explicit `subject_ref` (`{ "map": <doc>, "subject_ref": "@capability/<slug>" }`).
//
// Seams (all injectable for tests, real git/network by default):
//   - readCommittedFile — a committed path's exact bytes (`git show HEAD:<path>`);
//                         throws when the path isn't tracked in HEAD
//   - fetch             — the HTTP POST

/** The exact committed bytes of a repo-root-relative path (throws if untracked). */
export type ReadCommittedFileFn = (
  path: string,
  cwd: string,
) => Promise<string>;

export interface RunPushDeps {
  /** Working directory the subject/maps dir is resolved against (default: process.cwd()). */
  cwd?: string;
  /** Environment for SNAG_API_KEY / SNAG_BACKEND_URL (default: process.env). */
  env?: NodeJS.ProcessEnv;
  /** Git seam: a committed path's bytes (default: `git show HEAD:<path>`). */
  readCommittedFile?: ReadCommittedFileFn;
  /** HTTP seam (default: global `fetch`). */
  fetch?: typeof fetch;
  /** Opt in to sending the bearer over plaintext HTTP to a remote host (the
   * `--insecure` flag / `SNAG_ALLOW_HTTP=1`). Downgrades the hard-fail to a warning. */
  allowHttp?: boolean;
  /** Stdout sink (default: console.log). */
  log?: (message: string) => void;
  /** Stderr sink (default: console.error). */
  error?: (message: string) => void;
}

// The backend URL is infrastructure, not a per-user secret, so it defaults to
// the canonical prod endpoint (the snag.run Phoenix app) rather than localhost —
// the common user gets TLS without configuring anything. `SNAG_BACKEND_URL`
// overrides it for local dev (http://localhost:4000, loopback) or self-hosting.
const DEFAULT_BACKEND_URL = "https://snag.run";

/**
 * Run `snag push <subject>` for a **path** subject (`document`/`module`). Returns
 * a process exit code (0 pushed, 1 on any missing-key / no-committed-map / parse /
 * HTTP failure). The backend derives the subject grouping key from the pushed
 * document's own `subject.ref` (a path), so no explicit `subject_ref` is sent.
 */
export async function runPush(
  subject: string | undefined,
  deps: RunPushDeps = {},
): Promise<number> {
  const log = deps.log ?? ((m: string) => console.log(m));
  const error = deps.error ?? ((m: string) => console.error(m));

  if (!subject || subject.trim() === "") {
    error("usage: snag push <subject>");
    error("  <subject>  the source path whose committed map to push");
    error("             (e.g. `snag push src/auth.ts` or `snag push docs/spec.md`)");
    return 1;
  }

  return pushSubject(
    {
      file: mapFileFor(subject),
      label: subject,
      notFoundHint: "Run `snag map` for it and commit the result before pushing.",
    },
    deps,
    log,
    error,
  );
}

/**
 * Run `snag push capability "<name>"`. A capability's identity is its typed name,
 * not its (run-to-run-varying) discovered file set — so unlike a path subject we
 * resolve the committed map from the reserved capability namespace and
 * send an explicit `subject_ref = @capability/<slug>` (ADR 0010). That stable key
 * — not the document's discovered `subject.ref` — is what groups the Snapshot
 * timeline, so two runs of the same capability land in one timeline even as
 * discovery finds different files. Returns a process exit code (0 / 1).
 */
export async function runPushCapability(
  name: string | undefined,
  deps: RunPushDeps = {},
): Promise<number> {
  const log = deps.log ?? ((m: string) => console.log(m));
  const error = deps.error ?? ((m: string) => console.error(m));

  if (!name || name.trim() === "") {
    error('usage: snag push capability "<name>"');
    error("  <name>  the capability whose committed map to push");
    return 1;
  }

  const trimmed = name.trim();
  const key = capabilitySubjectKey(trimmed);
  return pushSubject(
    {
      file: mapFileFor(key),
      subjectRef: key,
      label: `capability "${trimmed}"`,
      notFoundHint: `Run \`snag map capability "${trimmed}"\` and commit the result before pushing.`,
    },
    deps,
    log,
    error,
  );
}

/** What differs between a path push and a capability push. */
interface PushTarget {
  /** The subject's canonical flat map file (repo-root-relative) to read from HEAD. */
  file: string;
  /** Explicit `subject_ref` to send (the stable capability key); omitted for
   * path subjects, where the backend derives it from the document. */
  subjectRef?: string;
  /** How the subject is named in the "no committed map" error. */
  label: string;
  /** The remediation line for the "no committed map" error. */
  notFoundHint: string;
}

/**
 * Shared push core: validate credentials + transport, read the subject's single
 * committed map file (`target.file` as tracked in HEAD), content-address the exact
 * bytes (#351), POST it, and report created-vs-deduped. Path and capability pushes
 * differ only in {@link PushTarget}.
 */
async function pushSubject(
  target: PushTarget,
  deps: RunPushDeps,
  log: (message: string) => void,
  error: (message: string) => void,
): Promise<number> {
  const cwd = deps.cwd ?? process.cwd();
  const env = deps.env ?? process.env;

  const apiKey = env.SNAG_API_KEY;
  if (!apiKey || apiKey.trim() === "") {
    error("Missing SNAG_API_KEY. Mint one with `mix snag.gen.api_key <email>` and export it.");
    return 1;
  }
  // `??` alone would keep an explicitly-empty `SNAG_BACKEND_URL=` (common in
  // shell profiles / CI), yielding a hostless endpoint; treat blank as unset.
  const configuredUrl = env.SNAG_BACKEND_URL;
  const backendUrl = normalizeBaseUrl(
    configuredUrl && configuredUrl.trim() !== "" ? configuredUrl : DEFAULT_BACKEND_URL,
  );
  // The bearer key is acts-as-user and long-lived — never send it in cleartext
  // to a non-loopback host. Fail closed on remote http:// so a misconfigured
  // backend can't leak the key; `--insecure` / `SNAG_ALLOW_HTTP=1` opts in
  // (TLS-terminating proxy / trusted private network) and downgrades to a warning.
  const allowHttp =
    deps.allowHttp === true ||
    env.SNAG_ALLOW_HTTP === "1" ||
    env.SNAG_ALLOW_HTTP?.toLowerCase() === "true";
  if (!ensureSecureTransport(backendUrl, allowHttp, error)) {
    return 1;
  }

  const readCommittedFile = deps.readCommittedFile ?? gitReadCommittedFile;
  const doFetch = deps.fetch ?? fetch;

  // Read the subject's single canonical map file as committed in HEAD (ADR 0010
  // Amendment, #368) — one file per subject, so there is no "newest of N" to
  // select. A read failure means the file isn't tracked in HEAD (not committed
  // yet, or nonexistent), which is the "no committed map" case.
  const { file, subjectRef, label, notFoundHint } = target;
  let raw: string;
  try {
    raw = await readCommittedFile(file, cwd);
  } catch {
    error(`No committed map for ${label} at ${file}.`);
    error(notFoundHint);
    return 1;
  }

  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch (cause) {
    error(`Committed map ${file} is not valid JSON: ${messageOf(cause)}`);
    return 1;
  }

  // Content-address the exact bytes we send. The backend recomputes sha256 over
  // the received body and rejects a mismatch (tamper check), then dedupes on the
  // hash so a retried push returns the existing Snapshot instead of a duplicate
  // (#351). Hash the serialized body string itself — the bytes on the wire — not
  // a re-canonicalized form, so the two hashes are byte-for-byte comparable.
  // A capability push carries an explicit `subject_ref` (the stable key) so the
  // backend groups by name, not by the document's varying discovered `ref`.
  const body = JSON.stringify(
    subjectRef ? { map: doc, subject_ref: subjectRef } : { map: doc },
  );
  const idempotencyKey = createHash("sha256").update(body, "utf8").digest("hex");

  const endpoint = `${backendUrl}/api/v1/snapshots`;
  let response: Response;
  try {
    response = await doFetch(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        authorization: `Bearer ${apiKey}`,
        "idempotency-key": idempotencyKey,
      },
      body,
    });
  } catch (cause) {
    error(`Could not reach the backend at ${endpoint}: ${messageOf(cause)}`);
    return 1;
  }

  if (response.status === 401) {
    error("Unauthorized (401) — check SNAG_API_KEY (mint a fresh key if it was revoked).");
    return 1;
  }

  if (!response.ok) {
    const detail = await safeBody(response);
    error(`Push failed (${response.status})${detail ? `: ${detail}` : ""}`);
    return 1;
  }

  const result = await snapshotResultFrom(response);
  if (result === undefined) {
    error("Push succeeded but the backend response had no snapshot id.");
    return 1;
  }

  // The backend returns 200 + `status: "already_exists"` when this exact body was
  // already pushed (a retry deduped to the existing Snapshot), vs 201 + "created"
  // for a fresh row. Surface the difference so a re-run reads as intentional
  // idempotency, not a silent no-op.
  const deduped = result.status === "already_exists";
  log(deduped ? `Already pushed ${file} (deduplicated)` : `Pushed ${file}`);
  log(`  snapshot ${result.id}`);
  log(`  ${backendUrl}/snapshots/${result.id}`);
  return 0;
}

/** Strip a trailing slash so `${base}/api/...` never doubles the separator. */
function normalizeBaseUrl(url: string): string {
  return url.replace(/\/+$/, "");
}

/**
 * Guard the bearer token against plaintext transport. Returns `false` (and
 * prints an error) when the key would ride `http://` to a **remote** host and
 * the caller has not opted in — the caller must then abort without sending.
 * Returns `true` for https, for loopback http (local dev), or for remote http
 * with `allowHttp` set (warning first).
 */
function ensureSecureTransport(
  base: string,
  allowHttp: boolean,
  emit: (m: string) => void,
): boolean {
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    return true; // a malformed URL surfaces later as a clear fetch error
  }
  const loopback =
    url.hostname === "localhost" ||
    url.hostname === "127.0.0.1" ||
    url.hostname === "[::1]" ||
    url.hostname === "::1";
  if (url.protocol !== "http:" || loopback) {
    return true; // https anywhere, or http to loopback — safe
  }
  // Remote plaintext HTTP: refuse unless explicitly opted in.
  if (allowHttp) {
    emit(
      `Warning: sending your API key over plaintext HTTP to ${url.host} ` +
        "(--insecure / SNAG_ALLOW_HTTP set).",
    );
    return true;
  }
  emit(
    `Refusing to send your API key over plaintext HTTP to ${url.host}. ` +
      "Use an https:// backend, or pass --insecure (SNAG_ALLOW_HTTP=1) to override.",
  );
  return false;
}

/**
 * Pull the snapshot `id` (and optional `status`) out of a 2xx JSON body;
 * `undefined` if the id is absent/unparsable.
 */
async function snapshotResultFrom(
  response: Response,
): Promise<{ id: string; status?: string } | undefined> {
  try {
    const body = (await response.json()) as { id?: unknown; status?: unknown };
    if (typeof body.id !== "string") return undefined;
    return {
      id: body.id,
      status: typeof body.status === "string" ? body.status : undefined,
    };
  } catch {
    return undefined;
  }
}

/** Best-effort short error body for a failed response (never throws). */
async function safeBody(response: Response): Promise<string> {
  try {
    return (await response.text()).slice(0, 500);
  } catch {
    return "";
  }
}

/**
 * Default git seam: the exact bytes of a committed path (`git show HEAD:<path>`),
 * so the pushed document is what was committed, not a possibly-dirty working copy.
 * Throws when `path` isn't tracked in HEAD (git exits non-zero) — the caller reads
 * that as the "no committed map" case. `path` is repo-root-relative; running from
 * the toplevel keeps resolution independent of the caller's cwd.
 */
async function gitReadCommittedFile(path: string, cwd: string): Promise<string> {
  const root = await gitToplevel(cwd);
  const { stdout } = await execFileAsync("git", ["show", `HEAD:${path}`], {
    cwd: root,
    maxBuffer: 64 * 1024 * 1024,
  });
  return stdout;
}

/** The repo root, so committed-map resolution is independent of the caller's cwd. */
async function gitToplevel(cwd: string): Promise<string> {
  const { stdout } = await execFileAsync("git", ["rev-parse", "--show-toplevel"], {
    cwd,
  });
  return stdout.trim();
}

/** Extract a human-readable message from a thrown value (Error or otherwise). */
function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
