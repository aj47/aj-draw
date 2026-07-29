import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@eac/model": resolve("packages/model/src/index.ts"),
      "@eac/runtime": resolve("packages/runtime/src/index.ts")
    }
  },
  test: {
    environment: "node",
    include: ["**/*.test.ts"],
    coverage: {
      reporter: ["text", "html"]
    }
  }
});
