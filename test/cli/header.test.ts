import { describe, expect, it } from "vitest";
import { visibleWidth } from "@earendil-works/pi-tui";

import { AtevaHeaderComponent } from "../../src/cli/ui/header.js";
import { createAtevaUiState } from "../../src/cli/ui/state.js";

describe("ATEVA interactive header", () => {
  const theme = {
    fg: (_color: string, text: string) => text,
    bold: (text: string) => text,
  } as unknown as import("@earendil-works/pi-coding-agent").Theme;

  it("renders the compact wordmark without blocky ASCII art", () => {
    const header = new AtevaHeaderComponent(theme, createAtevaUiState());
    const output = header.render(80).join("\n");

    expect(output).toContain("◆ ATEVA Agent");
    expect(output).toContain("Enterprise coding agent for automotive software teams");
    expect(output).not.toContain("╔═╗");
    expect(output).not.toContain("╠═╣");
  });

  it("lays out facts in two columns: workspace/agent left, model/session right", () => {
    const state = createAtevaUiState();
    state.workspace = "D:/workspace/ecu-app";
    state.agentId = "coder";
    state.agentDisplayName = "Coding Agent";
    state.modelReference = "deepseek/deepseek-v4-pro";
    state.sessionId = "019f7f6b-3b4a-7ff1-8a2c-0123456789ab";
    const header = new AtevaHeaderComponent(theme, state);
    const lines = header.render(100);

    const workspaceLine = lines.find((line) => line.includes("Workspace"));
    expect(workspaceLine).toBeDefined();
    expect(workspaceLine).toContain("D:/workspace/ecu-app");
    expect(workspaceLine).toContain("Model");
    expect(workspaceLine).toContain("deepseek/deepseek-v4-pro");

    const agentLine = lines.find((line) => line.includes("Coding Agent"));
    expect(agentLine).toBeDefined();
    expect(agentLine).toContain("Session");
    expect(agentLine).toContain("019f7f6b-3b4…");
  });

  it("keeps every boxed line within the render width", () => {
    const header = new AtevaHeaderComponent(theme, createAtevaUiState());
    for (const width of [56, 80, 120]) {
      for (const line of header.render(width)) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(width);
      }
    }
  });
});
