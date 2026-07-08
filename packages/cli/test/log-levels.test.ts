import { describe, expect, it } from "vitest";
import {
  resolveLogLevels,
  parseLogFlags,
  type LogLevel,
} from "../src/log.js";

// Level resolution (#45): a pure function from { flags, env } → { cli, engine }
// levels. Precedence HIGH→LOW: per-component flag > global flag > SNAG_LOG env >
// defaults (cli=normal, engine=quiet). Aliases: quiet=error, normal=info,
// verbose=debug. A malformed --log / SNAG_LOG value is a clear user error.

describe("resolveLogLevels — defaults", () => {
  it("defaults cli=normal, engine=quiet with no input", () => {
    expect(resolveLogLevels({}, {})).toEqual({ cli: "normal", engine: "quiet" });
  });
});

describe("resolveLogLevels — global flags", () => {
  it("-v/--verbose sets both components verbose", () => {
    expect(resolveLogLevels({ global: "verbose" }, {})).toEqual({
      cli: "verbose",
      engine: "verbose",
    });
  });
  it("-q/--quiet sets both components quiet", () => {
    expect(resolveLogLevels({ global: "quiet" }, {})).toEqual({
      cli: "quiet",
      engine: "quiet",
    });
  });
});

describe("resolveLogLevels — per-component flags", () => {
  it("--log engine=verbose overrides only engine", () => {
    expect(resolveLogLevels({ components: { engine: "verbose" } }, {})).toEqual({
      cli: "normal",
      engine: "verbose",
    });
  });
  it("--log cli=verbose,engine=quiet sets both", () => {
    expect(
      resolveLogLevels({ components: { cli: "verbose", engine: "quiet" } }, {}),
    ).toEqual({ cli: "verbose", engine: "quiet" });
  });
});

describe("resolveLogLevels — env SNAG_LOG", () => {
  it("SNAG_LOG=debug sets all (alias debug→verbose)", () => {
    expect(resolveLogLevels({}, { SNAG_LOG: "debug" })).toEqual({
      cli: "verbose",
      engine: "verbose",
    });
  });
  it("SNAG_LOG=cli:debug,engine:error is per-component", () => {
    expect(
      resolveLogLevels({}, { SNAG_LOG: "cli:debug,engine:error" }),
    ).toEqual({ cli: "verbose", engine: "quiet" });
  });
});

describe("resolveLogLevels — precedence", () => {
  it("per-component flag beats global flag beats env beats default", () => {
    // env sets both verbose; global flag quiet should beat env; per-component
    // engine=verbose should beat the global flag for engine only.
    const r = resolveLogLevels(
      { global: "quiet", components: { engine: "verbose" } },
      { SNAG_LOG: "debug" },
    );
    expect(r).toEqual({ cli: "quiet", engine: "verbose" });
  });
  it("global flag beats env", () => {
    expect(
      resolveLogLevels({ global: "verbose" }, { SNAG_LOG: "cli:error" }),
    ).toEqual({ cli: "verbose", engine: "verbose" });
  });
});

describe("parseLogFlags — flag surface", () => {
  it("strips -v/--verbose and sets global verbose", () => {
    const r = parseLogFlags(["-v", "spec", "foo.md"]);
    expect(r.error).toBeUndefined();
    expect(r.flags.global).toBe("verbose");
    expect(r.rest).toEqual(["spec", "foo.md"]);
  });
  it("strips -q/--quiet and sets global quiet", () => {
    const r = parseLogFlags(["--quiet", "foo.md"]);
    expect(r.flags.global).toBe("quiet");
    expect(r.rest).toEqual(["foo.md"]);
  });
  it("parses --log engine=verbose (spaced)", () => {
    const r = parseLogFlags(["--log", "engine=verbose", "foo.md"]);
    expect(r.flags.components).toEqual({ engine: "verbose" });
    expect(r.rest).toEqual(["foo.md"]);
  });
  it("parses --log=cli=verbose,engine=quiet (equals + comma list)", () => {
    const r = parseLogFlags(["--log=cli=verbose,engine=quiet"]);
    expect(r.flags.components).toEqual({ cli: "verbose", engine: "quiet" });
  });
  it("merges repeated --log flags", () => {
    const r = parseLogFlags([
      "--log",
      "cli=verbose",
      "--log",
      "engine=quiet",
    ]);
    expect(r.flags.components).toEqual({ cli: "verbose", engine: "quiet" });
  });
  it("accepts alias levels error/info/debug", () => {
    const r = parseLogFlags(["--log", "cli=debug,engine=error"]);
    expect(r.flags.components).toEqual({ cli: "debug", engine: "error" });
  });
  it("rejects an unknown component", () => {
    expect(parseLogFlags(["--log", "renderer=verbose"]).error).toMatch(
      /component/i,
    );
  });
  it("rejects an unknown level", () => {
    expect(parseLogFlags(["--log", "cli=loud"]).error).toMatch(/level/i);
  });
  it("rejects a malformed --log value (no =)", () => {
    expect(parseLogFlags(["--log", "verbose"]).error).toMatch(/--log/);
  });
  it("rejects --log with no value", () => {
    expect(parseLogFlags(["--log"]).error).toMatch(/Missing value/);
  });
  it("rejects an all-separator --log list (--log=,)", () => {
    expect(parseLogFlags(["--log=,"]).error).toMatch(/--log/);
  });
  it("rejects an all-separator --log list (spaced --log ,)", () => {
    expect(parseLogFlags(["--log", ","]).error).toMatch(/--log/);
  });
  it("an absent --log still resolves to defaults", () => {
    const r = parseLogFlags(["spec", "foo.md"]);
    expect(r.error).toBeUndefined();
    expect(r.flags.components).toBeUndefined();
    expect(resolveLogLevels(r.flags, {})).toEqual({ cli: "normal", engine: "quiet" });
  });
  it("leaves non-log args untouched in rest", () => {
    const r = parseLogFlags(["--adapter", "openai", "foo.md", "-v"]);
    expect(r.rest).toEqual(["--adapter", "openai", "foo.md"]);
    expect(r.flags.global).toBe("verbose");
  });
});

describe("resolveLogLevels — rejects bad env", () => {
  it("returns an error for a malformed SNAG_LOG value", () => {
    const r = resolveLogLevels({}, { SNAG_LOG: "cli:loud" }, { strict: true });
    expect(r).toHaveProperty("error");
  });
  it("strict: rejects an all-separator SNAG_LOG list", () => {
    const r = resolveLogLevels({}, { SNAG_LOG: " , " }, { strict: true });
    expect(r).toHaveProperty("error");
  });
  it("lenient: an all-separator SNAG_LOG list falls back to defaults", () => {
    const r = resolveLogLevels({}, { SNAG_LOG: " , " });
    expect(r).toEqual({ cli: "normal", engine: "quiet" });
  });
});

// Type sanity: LogLevel is the canonical three-level set.
const _levels: LogLevel[] = ["quiet", "normal", "verbose"];
void _levels;
