import js from "@eslint/js";
import globals from "globals";
import prettier from "eslint-config-prettier";

export default [
  {
    ignores: ["**/node_modules/**", ".tools/**", ".local/**", "coverage/**", "artifacts/**"],
  },
  js.configs.recommended,
  {
    // Extension content/popup scripts run in the browser with the chrome API.
    files: ["extension/**/*.js"],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "script",
      globals: {
        ...globals.browser,
        chrome: "readonly",
        module: "writable",
        importScripts: "readonly",
      },
    },
  },
  {
    // Tests run under Node/Vitest.
    files: ["tests/**/*.{js,mjs}", "*.config.js"],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "module",
      globals: {
        ...globals.node,
        ...globals.vitest,
      },
    },
  },
  {
    // Tooling scripts run under Node but also contain in-page (browser) callbacks
    // passed to Puppeteer's page.evaluate.
    files: ["scripts/**/*.{js,mjs}", "tools/browser/**/*.{js,mjs}"],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "module",
      globals: {
        ...globals.node,
        ...globals.browser,
      },
    },
  },
  prettier,
];
