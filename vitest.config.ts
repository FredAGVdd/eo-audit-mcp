import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    setupFiles: ["test/setup.ts"],
    environment: "node",
    coverage: {
      provider: "v8",
      include: ["src/**"],
      exclude: ["src/index.ts"], // 4-line stdio bootstrap, exercised by test/bin.test.ts in a child process
      reporter: ["text", "html"],
    },
  },
});
