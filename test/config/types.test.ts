import { describe, expect, it } from "vitest";

import { DEFAULT_CONFIG, parseConfig } from "../../src/config/types.js";

describe("ATEVA configuration parsing", () => {
  it("enables bounded tool output compression by default", () => {
    const parsed = parseConfig({});

    expect(parsed.automaticCodeVerification).toBe(true);
    expect(parsed.toolOutputCompression).toBe(true);
    expect(parsed.toolOutputCompressionThresholdBytes).toBe(16 * 1024);
    expect(parsed.toolOutputCompressionTargetBytes).toBe(8 * 1024);
    expect(parsed.contextToolsMode).toBe("additive");
    expect(parsed.shellCommandPolicy).toBe("allow");
    expect(parsed.shellAskNonInteractive).toBe("deny");
    expect(parsed.mcpProxyEnabled).toBe(false);
    expect(parsed.mcpProxyTimeoutMs).toBe(10_000);
  });

  it("accepts an explicit disabled policy with valid byte limits", () => {
    expect(
      parseConfig({
        ...DEFAULT_CONFIG,
        automaticCodeVerification: false,
        toolOutputCompression: false,
        toolOutputCompressionThresholdBytes: 32 * 1024,
        toolOutputCompressionTargetBytes: 12 * 1024,
      }),
    ).toMatchObject({
      automaticCodeVerification: false,
      toolOutputCompression: false,
      toolOutputCompressionThresholdBytes: 32 * 1024,
      toolOutputCompressionTargetBytes: 12 * 1024,
    });
  });

  it("rejects a target that is not smaller than the activation threshold", () => {
    expect(() =>
      parseConfig({
        ...DEFAULT_CONFIG,
        toolOutputCompressionThresholdBytes: 8 * 1024,
        toolOutputCompressionTargetBytes: 8 * 1024,
      }),
    ).toThrow(
      "toolOutputCompressionTargetBytes must be smaller than toolOutputCompressionThresholdBytes",
    );
  });
});
