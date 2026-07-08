import { describe, expect, it } from "vitest";
import { ENGINE_PACKAGE } from "../src/index.js";

// Smoke test: proves the workspace + Vitest wiring discovers and runs this
// package's suite, and that the package's source compiles and imports.
describe("@snag-run/engine smoke", () => {
  it("exposes its package marker", () => {
    expect(ENGINE_PACKAGE).toBe("@snag-run/engine");
  });
});
