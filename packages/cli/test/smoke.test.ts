import { describe, expect, it } from "vitest";
import { CLI_PACKAGE } from "../src/index.js";

// Smoke test: proves the workspace + Vitest wiring discovers and runs this
// package's suite, and that the package's source compiles and imports.
describe("@snag-run/cli smoke", () => {
  it("exposes its package marker", () => {
    expect(CLI_PACKAGE).toBe("@snag-run/cli");
  });
});
