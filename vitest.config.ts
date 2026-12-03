import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    setupFiles: ["test/setup.ts"],
    environment: "node",
    // The linear-time tests (growthRatio) run the analyzers on large inputs many times. With coverage on a
    // slow CI runner, one test can take more than the default of 5 s. The ratio assertion still checks the speed.
    testTimeout: 30_000,
    coverage: {
      provider: "v8",
      include: ["src/**"],
      exclude: ["src/index.ts"], // 4-line stdio bootstrap, exercised by test/bin.test.ts in a child process
      reporter: ["text", "html"],
    },
  },
});
