import { defineConfig } from "vitest/config";

// Shared Vitest config every package extends via mergeConfig, so test
// conventions live in one place for the whole CLI workspace.
export default defineConfig({
  test: {
    include: ["src/**/*.test.ts", "test/**/*.test.ts"],
    environment: "node",
  },
});
