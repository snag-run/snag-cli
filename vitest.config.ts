import { defineConfig } from "vitest/config";

// Root Vitest config. `projects` discovers each package's own vitest config so
// `pnpm test` at the workspace root runs every package's suite. Each package
// stays test-first (TDD) ready via packages/*/vitest.config.ts.
export default defineConfig({
  test: {
    projects: ["packages/*/vitest.config.ts"],
  },
});
