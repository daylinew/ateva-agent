import { describe, expect, it } from "vitest";

import { parseConfig } from "../../src/config/types.js";

describe("long-running Harness configuration", () => {
  it("uses bounded, long-duration defaults without CPU or disk quotas", () => {
    const config = parseConfig({});

    expect(config).toMatchObject({
      harnessMaxTurns: 256,
      harnessMaxToolCalls: 2048,
      harnessMaxRepeatedToolCalls: 12,
      harnessMaxNoProgressTurns: 8,
      harnessHeartbeatIntervalMs: 15_000,
      harnessWatchdogTimeoutMs: 600_000,
      harnessMaxDurationMs: 86_400_000,
      sandboxMode: "host",
      sandboxImage: "node:22-bookworm-slim",
    });
    expect(config).not.toHaveProperty("cpuQuota");
    expect(config).not.toHaveProperty("diskQuota");
    expect(config).not.toHaveProperty("domainAllowlist");
  });

  it("accepts Docker and Podman but rejects unknown sandbox modes", () => {
    expect(parseConfig({ sandboxMode: "docker" }).sandboxMode).toBe("docker");
    expect(parseConfig({ sandboxMode: "podman" }).sandboxMode).toBe("podman");
    expect(() => parseConfig({ sandboxMode: "virtualbox" })).toThrow("sandboxMode");
  });
});
