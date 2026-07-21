import { describe, expect, it } from "vitest";

import { BRAND, brandedUserAgent } from "../src/brand.js";

describe("ATEVA Agent brand", () => {
  it("exposes only the product identity used by clients", () => {
    expect(BRAND.productName).toBe("ATEVA Agent");
    expect(BRAND.cliName).toBe("ateva-agent");
    expect(brandedUserAgent()).toBe("ateva-agent/0.1.0");
  });
});

