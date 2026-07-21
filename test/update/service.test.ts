import { describe, expect, it, vi } from "vitest";

import { AtevaUpdateService, compareVersions } from "../../src/update/service.js";

describe("AtevaUpdateService", () => {
  it("compares stable semantic versions", () => {
    expect(compareVersions("0.2.0", "0.1.9")).toBe(1);
    expect(compareVersions("1.0.0-beta.1", "1.0.0")).toBe(-1);
    expect(compareVersions("v1.0.0", "1.0.0")).toBe(0);
  });

  it("checks and installs only when an update is available", async () => {
    const installer = vi.fn(async () => undefined);
    const service = new AtevaUpdateService({
      fetch: vi.fn(async () => new Response(JSON.stringify({ version: "0.2.0" }), { status: 200 })),
      runInstaller: installer,
    });
    const check = await service.check();
    expect(check.updateAvailable).toBe(true);
    await service.install(check);
    expect(installer).toHaveBeenCalledWith("ateva-agent@0.2.0");
  });
});
