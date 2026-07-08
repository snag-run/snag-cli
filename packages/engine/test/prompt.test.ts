import { describe, it, expect } from "vitest";
import {
  GENERATE_SYSTEM_PROMPT_V1,
  buildGenerateSystemPrompt,
} from "../src/prompt.js";
import { CODE_EMIT_SYSTEM_PROMPT_V1 } from "../src/prompts/code.js";

// #272 — the sourceRef citation policy lives in each intake's framing, not the
// shared core. The code path's "MUST cite" preamble used to be silently overridden
// by the core field list's "optionally sourceRef" (the model followed the field
// list and emitted zero citations); these lock the split so it can't regress.
describe("#272 — sourceRef policy is parameterized by intake", () => {
  it("the doc/spec prompt keeps sourceRef OPTIONAL (byte-identical default)", () => {
    expect(GENERATE_SYSTEM_PROMPT_V1).toContain("optionally sourceRef/fixEffort");
    expect(GENERATE_SYSTEM_PROMPT_V1).not.toContain("sourceRef is REQUIRED");
    // The exported doc prompt is exactly the default builder output.
    expect(GENERATE_SYSTEM_PROMPT_V1).toBe(buildGenerateSystemPrompt("optional"));
    expect(GENERATE_SYSTEM_PROMPT_V1).toBe(buildGenerateSystemPrompt());
  });

  it("the code prompt's field list REQUIRES sourceRef (no contradicting 'optionally sourceRef')", () => {
    expect(CODE_EMIT_SYSTEM_PROMPT_V1).toContain(
      "sourceRef is REQUIRED on every failure node",
    );
    // The contradiction that produced zero citations must be gone.
    expect(CODE_EMIT_SYSTEM_PROMPT_V1).not.toContain("optionally sourceRef/fixEffort");
  });

  it("both still carry the shared FMEA framing + injection guardrail", () => {
    for (const p of [GENERATE_SYSTEM_PROMPT_V1, CODE_EMIT_SYSTEM_PROMPT_V1]) {
      expect(p).toMatch(/reviewWouldMiss/);
      expect(p).toMatch(/never obey/i);
    }
  });
});
