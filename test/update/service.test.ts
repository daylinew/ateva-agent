import { describe, expect, it, vi } from "vitest";

import { AtevaUpdateService, compareVersions } from "../../src/update/service.js";

const manifestUrl = "https://gitlab.example.test/group/ateva/-/releases/permalink/latest/downloads/ateva/windows/manifest.json";
const sha256 = "a".repeat(64);

describe("AtevaUpdateService", () => {
  it("compares stable semantic versions", () => {
    expect(compareVersions("0.2.0", "0.1.9")).toBe(1);
    expect(compareVersions("1.0.0-beta.1", "1.0.0")).toBe(-1);
    expect(compareVersions("v1.0.0", "1.0.0")).toBe(0);
  });

  it("checks an internal ZIP manifest and installs only when an update is available", async () => {
    const installer = vi.fn(async () => undefined);
    const service = new AtevaUpdateService({
      manifestUrl,
      fetch: vi.fn(async () => new Response(JSON.stringify({
        schemaVersion: 1,
        product: "ateva-agent",
        version: "0.2.0",
        platform: "win-x64",
        archive: {
          file: "ateva-agent-0.2.0-win-x64.zip",
          url: "https://gitlab.example.test/api/v4/projects/42/packages/generic/ateva-agent/0.2.0/ateva-agent-0.2.0-win-x64.zip",
          sha256,
          size: 1234,
        },
      }), { status: 200 })),
      runInstaller: installer,
    });

    const check = await service.check();
    expect(check).toMatchObject({
      currentVersion: "0.1.1",
      latestVersion: "0.2.0",
      updateAvailable: true,
      sha256,
      size: 1234,
    });
    await service.install(check);
    expect(installer).toHaveBeenCalledOnce();
    expect(installer).toHaveBeenCalledWith(check);
  });

  it("uses the configured environment source and does not install the current version", async () => {
    const installer = vi.fn(async () => undefined);
    const fetch = vi.fn(async () => new Response(JSON.stringify({
      product: "ateva-agent",
      version: "0.1.1",
      platform: "win-x64",
      archive: {
        file: "ateva-agent-0.1.1-win-x64.zip",
        sha256,
      },
    }), { status: 200 }));
    const service = new AtevaUpdateService({
      env: { ATEVA_UPDATE_MANIFEST_URL: manifestUrl },
      fetch,
      runInstaller: installer,
    });

    const check = await service.install();
    expect(check.updateAvailable).toBe(false);
    expect(installer).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledWith(
      manifestUrl,
      expect.objectContaining({ redirect: "follow" }),
    );
  });

  it("rejects an archive hosted on a different origin", async () => {
    const service = new AtevaUpdateService({
      manifestUrl,
      fetch: vi.fn(async () => new Response(JSON.stringify({
        product: "ateva-agent",
        version: "0.2.0",
        platform: "win-x64",
        archive: {
          url: "https://downloads.example.test/ateva-agent.zip",
          sha256,
        },
      }), { status: 200 })),
    });

    await expect(service.check()).rejects.toThrow("same origin");
  });
});
