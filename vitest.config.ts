import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    server: {
      deps: {
        external: ["@earendil-works/pi-coding-agent", /vendor[\\/]pi-coding-agent/u],
      },
    },
    coverage: {
      enabled: false,
    },
  },
});
