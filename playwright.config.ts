import { defineConfig } from "@playwright/test";
export default defineConfig({
  webServer: process.env.CI
    ? {
        command: "node dist/server.js",
        url: "http://127.0.0.1:3000/ready",
        timeout: 60000,
        env: {
          JWT_SECRET: "ci-only-placeholder-at-least-32-characters",
          PAYMENT_WEBHOOK_SECRET: "whsec_aiopen_r2_test",
          ENABLE_EVAL_ENDPOINTS: "true",
          GEMINI_API_KEY: "",
          LOG_LEVEL: "silent",
        },
      }
    : undefined,
  testDir: "tests",
  testMatch: "frontend.spec.ts",
  workers: 1,
  timeout: 90000,
  expect: { timeout: 15000 },
  use: {
    baseURL: process.env.FRONTEND_BASE_URL || "http://127.0.0.1:3000",
    browserName: "chromium",
    channel: process.env.CI ? undefined : "chrome",
    viewport: { width: 1440, height: 1100 },
    screenshot: "only-on-failure",
    trace: "off",
  },
});
