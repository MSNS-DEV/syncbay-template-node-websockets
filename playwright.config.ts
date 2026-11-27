import { defineConfig, devices } from "@playwright/test";

// E2E tests run against an already running stack (`docker compose -f compose.yaml -f compose.scale.yaml up`).
// APP_URL is instance A, APP_URL_B the second instance behind the same Redis.
const baseURL = process.env.APP_URL ?? `http://localhost:${process.env.APP_PORT ?? "3000"}`;

export default defineConfig({
  testDir: "e2e",
  timeout: 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: [["list"]],
  use: {
    baseURL,
    viewport: { width: 1280, height: 800 },
    trace: "retain-on-failure",
  },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 800 } } },
  ],
});
