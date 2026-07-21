import { describe, expect, it } from "vitest";

import { helpText } from "../../src/cli/app.js";

describe("long-running CLI help", () => {
  it("advertises inspection, recovery, Workflow history, and updates", () => {
    const help = helpText();

    expect(help).toContain("task show <run-id>");
    expect(help).toContain("task resume <run-id>");
    expect(help).toContain("workflow runs");
    expect(help).toContain("workflow resume <run-id>");
    expect(help).toContain("update install");
  });
});
