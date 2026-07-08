import { describe, expect, it } from "vitest";
import { CLI_VERSION, parseViewArgs, runCli } from "../src/index.js";

describe("parseViewArgs", () => {
  it("returns nothing for no args", () => {
    expect(parseViewArgs([], {})).toEqual({});
  });

  it("reads a bare map path", () => {
    expect(parseViewArgs([".snag/maps/docs/foo.json"], {})).toEqual({
      mapArg: ".snag/maps/docs/foo.json",
    });
  });

  it("reads --port, -p, and --port= forms", () => {
    expect(parseViewArgs(["--port", "8080"], {})).toEqual({ port: 8080 });
    expect(parseViewArgs(["-p", "8080"], {})).toEqual({ port: 8080 });
    expect(parseViewArgs(["--port=8080"], {})).toEqual({ port: 8080 });
  });

  it("reads a map path and a port together, in any order", () => {
    expect(parseViewArgs(["foo.json", "--port", "8080"], {})).toEqual({
      mapArg: "foo.json",
      port: 8080,
    });
    expect(parseViewArgs(["--port", "8080", "foo.json"], {})).toEqual({
      mapArg: "foo.json",
      port: 8080,
    });
  });

  it("falls back to SNAG_VIEW_PORT when no flag is given", () => {
    expect(parseViewArgs([], { SNAG_VIEW_PORT: "9000" })).toEqual({
      port: 9000,
    });
  });

  it("prefers an explicit flag over SNAG_VIEW_PORT", () => {
    expect(
      parseViewArgs(["--port", "8080"], { SNAG_VIEW_PORT: "9000" }),
    ).toEqual({ port: 8080 });
  });

  it("errors on a non-numeric, fractional, negative, or out-of-range port", () => {
    for (const bad of ["abc", "12.5", "-1", "70000", "99999"]) {
      expect(parseViewArgs(["--port", bad], {}).error).toMatch(/Invalid port/);
    }
  });

  it("errors when a port flag has no value instead of silently using the default", () => {
    expect(parseViewArgs(["--port"], {}).error).toMatch(/Missing value/);
    expect(parseViewArgs(["--port="], {}).error).toMatch(/Missing value/);
    // An explicit empty flag must not silently fall back to the env var either.
    expect(parseViewArgs(["--port"], { SNAG_VIEW_PORT: "9000" }).error).toMatch(
      /Missing value/,
    );
  });

  it("accepts the boundary ports 0 and 65535", () => {
    expect(parseViewArgs(["--port", "0"], {})).toEqual({ port: 0 });
    expect(parseViewArgs(["--port", "65535"], {})).toEqual({ port: 65535 });
  });
});

describe("runCli — dispatch", () => {
  it("prints usage and exits non-zero with no command", async () => {
    const out: string[] = [];
    const code = await runCli([], { log: (m) => out.push(m), error: () => {} });
    expect(code).toBe(1);
    expect(out.join("\n")).toMatch(/Usage/);
  });

  it("prints usage and exits zero for help", async () => {
    const out: string[] = [];
    const code = await runCli(["help"], {
      log: (m) => out.push(m),
      error: () => {},
    });
    expect(code).toBe(0);
    expect(out.join("\n")).toMatch(/snag map ingest/);
  });

  it("rejects an unknown command with a non-zero exit", async () => {
    const errs: string[] = [];
    const code = await runCli(["frobnicate"], {
      log: () => {},
      error: (m) => errs.push(m),
    });
    expect(code).toBe(1);
    expect(errs.join("\n")).toMatch(/Unknown command/);
  });

  it("prints the version and exits zero for --version and -V", async () => {
    for (const flag of ["--version", "-V"]) {
      const out: string[] = [];
      const code = await runCli([flag], {
        log: (m) => out.push(m),
        error: () => {},
        version: "9.9.9",
      });
      expect(code).toBe(0);
      expect(out).toEqual(["9.9.9"]);
    }
  });

  it("exposes a resolvable CLI_VERSION from the package manifest", () => {
    expect(CLI_VERSION).toMatch(/^\d+\.\d+\.\d+/);
  });

  it("routes `map` with a missing file to a usage error (exit 1)", async () => {
    const errs: string[] = [];
    const code = await runCli(["map"], {
      log: () => {},
      error: (m) => errs.push(m),
    });
    expect(code).toBe(1);
    expect(errs.join("\n")).toMatch(/usage: snag map/);
  });
});
