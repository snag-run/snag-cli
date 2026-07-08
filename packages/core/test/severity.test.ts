import { describe, expect, it } from "vitest";
import { severityBand } from "../src/index.js";

// scores.severity (1-5) is the single source of truth for impact; the
// categorical band is *derived* (5 -> critical, 4 -> high, 3 -> medium,
// 1-2 -> low) per cli-v1.md "Severity — single source of truth".
describe("severityBand", () => {
  it("maps 5 to critical", () => {
    expect(severityBand(5)).toBe("critical");
  });

  it("maps 4 to high", () => {
    expect(severityBand(4)).toBe("high");
  });

  it("maps 3 to medium", () => {
    expect(severityBand(3)).toBe("medium");
  });

  it("maps 2 to low", () => {
    expect(severityBand(2)).toBe("low");
  });

  it("maps 1 to low", () => {
    expect(severityBand(1)).toBe("low");
  });
});
