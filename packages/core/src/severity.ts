// Severity band derivation. `scores.severity` (integer 1-5) is the single
// source of truth for impact (cli-v1.md "Severity — single source of truth").
// The categorical band is *dropped from the schema* and derived wherever a
// label is needed: 5 -> critical, 4 -> high, 3 -> medium, 1-2 -> low.

export const SEVERITY_BANDS = ["critical", "high", "medium", "low"] as const;
export type SeverityBand = (typeof SEVERITY_BANDS)[number];

/** Derive the categorical band from the 1-5 FMEA severity score. */
export function severityBand(severity: number): SeverityBand {
  if (severity >= 5) return "critical";
  if (severity === 4) return "high";
  if (severity === 3) return "medium";
  return "low";
}
