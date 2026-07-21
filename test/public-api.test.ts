import { describe, expect, it } from "vitest";

import * as ateva from "../src/index.js";

describe("ATEVA Agent public SDK", () => {
  it("exports the branded runtime, subagent, and workflow surfaces", () => {
    expect(ateva.AtevaRuntimeFactory).toBeTypeOf("function");
    expect(ateva.AgentRegistry).toBeTypeOf("function");
    expect(ateva.SubagentOrchestrator).toBeTypeOf("function");
    expect(ateva.RuntimeSubagentInvoker).toBeTypeOf("function");
    expect(ateva.AtevaWorkflowEngine).toBeTypeOf("function");
    expect(ateva.AtevaRuntimeAgentExecutor).toBeTypeOf("function");
    expect(ateva.loadAgentRegistry).toBeTypeOf("function");
    expect(ateva.AtevaAcpAgent).toBeTypeOf("function");
    expect(ateva.LspClientManager).toBeTypeOf("function");
    expect(ateva.createLspTool).toBeTypeOf("function");
    expect(ateva.SessionCatalog).toBeTypeOf("function");
    expect(ateva.SessionService).toBeTypeOf("function");
  });

  it("does not expose legacy engine-branded constructors", () => {
    expect("PiRuntimeFactory" in ateva).toBe(false);
    expect("PiRuntimeAgentExecutor" in ateva).toBe(false);
  });
});
