import js from "@eslint/js";
import tseslint from "typescript-eslint";

// Flat config (ESLint 9+). Lints the TS workspace.
export default tseslint.config(
  {
    ignores: ["**/dist/**", "**/node_modules/**", "**/*.d.ts"],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["**/*.ts"],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: "module",
    },
  },
);
