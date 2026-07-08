import {
  existsSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FailureMap } from "@snag-run/core";
import { MAP_USAGE, runMapCommand } from "../src/commands/map.js";

// `snag map` is now a thin, key-free dispatcher (#370): generation was removed,
// so the only subcommands are `ingest` and `validate`. These tests pin the
// routing, the removed-surface rejection, and the usage/help exits — no engine,
// no provider key, no network on any path.

// A minimal valid failure-map/v1 document for the ingest/validate round-trips.
const validDoc: FailureMap = {
  schema: "failure-map/v1",
  subject: { kind: "module", ref: "src/auth.ts", title: "Auth" },
  nodes: [
    { id: "a", type: "step", label: "A" },
    { id: "b", type: "terminal", label: "Done" },
  ],
  edges: [{ from: "a", to: "b", type: "happy" }],
  meta: {
    engineVersion: "agent-skill",
    generatedAt: "2026-07-06T00:00:00.000Z",
    harness: "claude-code",
    adapter: "anthropic",
    model: "claude-opus-4-8",
    promptVersion: "skill:explore-v1+code-v1",
    tokenUsage: { input: 0, output: 0, total: 0 },
  },
} as FailureMap;

let root: string;

function emit(doc: unknown, name = "emitted.json"): string {
  writeFileSync(join(root, name), JSON.stringify(doc, null, 2));
  return name;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "snag-map-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("runMapCommand — routes ingest", () => {
  it("ingests a valid map to the flat committed path", async () => {
    const log = vi.fn();
    const code = await runMapCommand(["ingest", emit(validDoc)], {
      cwd: root,
      log,
      error: vi.fn(),
    });
    expect(code).toBe(0);
    expect(existsSync(join(root, ".snag/maps/src/auth.json"))).toBe(true);
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining("Ingested Snag Map"),
    );
  });

  it("tolerates a stripped logging flag before the file", async () => {
    const code = await runMapCommand(["ingest", "-q", emit(validDoc)], {
      cwd: root,
      log: vi.fn(),
      error: vi.fn(),
    });
    expect(code).toBe(0);
    expect(existsSync(join(root, ".snag/maps/src/auth.json"))).toBe(true);
  });
});

describe("runMapCommand — routes validate", () => {
  it("validates a schema-valid map (exit 0, no write)", async () => {
    const log = vi.fn();
    const code = await runMapCommand(["validate", emit(validDoc)], {
      cwd: root,
      log,
      error: vi.fn(),
    });
    expect(code).toBe(0);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("Valid Snag Map"));
    expect(existsSync(join(root, ".snag"))).toBe(false);
  });

  it("fails a schema-invalid map (exit 1)", async () => {
    const bad = { schema: "failure-map/v1", subject: { kind: "module", title: "x" } };
    const code = await runMapCommand(["validate", emit(bad, "bad.json")], {
      cwd: root,
      log: vi.fn(),
      error: vi.fn(),
    });
    expect(code).toBe(1);
  });
});

describe("runMapCommand — help and empty", () => {
  it.each(["--help", "-h", "help"])("prints usage and exits 0 for %s", async (arg) => {
    const log = vi.fn();
    const code = await runMapCommand([arg], { cwd: root, log, error: vi.fn() });
    expect(code).toBe(0);
    expect(log).toHaveBeenCalledWith(MAP_USAGE);
  });

  it("errors with usage on no subcommand", async () => {
    const error = vi.fn();
    const code = await runMapCommand([], { cwd: root, log: vi.fn(), error });
    expect(code).toBe(1);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("usage: snag map"));
  });
});

describe("runMapCommand — generation is gone (#370)", () => {
  it.each(["spec", "module", "capability", "--adapter", "docs/foo.md"])(
    "rejects the removed generate surface: %s",
    async (arg) => {
      const error = vi.fn();
      const code = await runMapCommand([arg, "x"], {
        cwd: root,
        log: vi.fn(),
        error,
      });
      expect(code).toBe(1);
      expect(error).toHaveBeenCalledWith(
        expect.stringContaining("Unknown `snag map` subcommand"),
      );
    },
  );

  it("MAP_USAGE advertises the key-free surface only", () => {
    expect(MAP_USAGE).toContain("ingest");
    expect(MAP_USAGE).toContain("validate");
    expect(MAP_USAGE).not.toContain("--adapter");
    expect(MAP_USAGE).not.toMatch(/\bcapability\b/);
  });
});
