import { describe, expect, it } from "vitest";

import {
  chooseModel,
  type ModelSelectorTerminal,
  type ModelSelectorWriter,
  type SelectableModelLike,
} from "../../src/cli/model-selector.js";

describe("CMD model selector pagination", () => {
  it("rejects a hidden first-page number while on page 2 and keeps waiting", async () => {
    const terminal = new ScriptedTerminal(["n", "1", "q"]);
    const stdout = new BufferWriter();
    const stderr = new BufferWriter();

    const selected = await chooseModel({
      terminal,
      stdout,
      stderr,
      loadCatalog: () => ({ models: createModels(15) }),
    });

    expect(selected).toBeUndefined();
    expect(terminal.prompts).toHaveLength(3);
    expect(stdout.text).toContain("Page 2/2");
    expect(stderr.text).toContain(
      "Model number 1 is not displayed on page 2 (visible numbers: 11-15)",
    );
  });

  it("accepts a global number that is visible on the current page", async () => {
    const terminal = new ScriptedTerminal(["n", "11"]);
    const stdout = new BufferWriter();
    const stderr = new BufferWriter();

    const selected = await chooseModel({
      terminal,
      stdout,
      stderr,
      loadCatalog: () => ({ models: createModels(15) }),
    });

    expect(selected?.reference).toBe("provider/model-11");
    expect(terminal.prompts).toHaveLength(2);
    expect(stdout.text).toMatch(/\b11\s+provider\/model-11/u);
    expect(stderr.text).toBe("");
  });
});

class ScriptedTerminal implements ModelSelectorTerminal {
  readonly prompts: string[] = [];

  constructor(private readonly inputs: Array<string | undefined>) {}

  async readLine(prompt: string): Promise<string | undefined> {
    this.prompts.push(prompt);
    return this.inputs.shift();
  }

  cancelPendingRead(): void {}
}

class BufferWriter implements ModelSelectorWriter {
  text = "";

  write(text: string): void {
    this.text += text;
  }
}

function createModels(count: number): SelectableModelLike[] {
  return Array.from({ length: count }, (_unused, index) => {
    const number = String(index + 1).padStart(2, "0");
    return {
      reference: `provider/model-${number}`,
      provider: "provider",
      id: `model-${number}`,
      name: `Model ${number}`,
      contextWindow: 32_768,
      reasoning: false,
    };
  });
}
