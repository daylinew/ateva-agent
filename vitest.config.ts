import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    exclude: [...configDefaults.exclude, ".tmp/**"],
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
