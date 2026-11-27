import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      { test: { name: "unit", include: ["tests/unit/**/*.test.ts"] } },
      // Needs TEST_REDIS_URL (a Redis database the tests may flush).
      { test: { name: "redis", include: ["tests/redis/**/*.test.ts"], fileParallelism: false } },
      // Needs the running stack: APP_URL (default http://localhost:$APP_PORT), APP_URL_B for the second instance.
      {
        test: {
          name: "integration",
          include: ["tests/integration/**/*.test.ts"],
          fileParallelism: false,
          testTimeout: 30_000,
        },
      },
    ],
  },
});
