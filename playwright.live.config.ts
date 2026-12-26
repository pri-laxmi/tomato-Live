import { defineConfig } from "@playwright/test";
import base from "./playwright.config.js";

// Explicit opt-in. This targets an already running server with its real Gemini key.
// Regular tests and CI never run these provider requests.
export default defineConfig({
  ...base,
  webServer: undefined,
  testMatch: "frontend-live.spec.ts",
  timeout: 180000,
  expect: { timeout: 35000 },
  use: { ...base.use, screenshot: "only-on-failure", trace: "off" },
});
