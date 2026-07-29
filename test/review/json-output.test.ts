import { describe, expect, it } from "vitest";

import { parseSingleJsonObject } from "../../src/review/json-output.js";

describe("model JSON extraction", () => {
  it("prefers a direct JSON value", () => {
    expect(parseSingleJsonObject('{"ok":true}')).toEqual({ ok: true });
  });

  it("extracts one fenced JSON object from surrounding prose", () => {
    expect(parseSingleJsonObject(`Analysis complete.
\`\`\`json
{"ok":true,"text":"brace } inside a string"}
\`\`\`
End.`)).toEqual({ ok: true, text: "brace } inside a string" });
  });

  it("extracts one unfenced JSON object from surrounding prose", () => {
    expect(parseSingleJsonObject('Result: {"ok":true} End.')).toEqual({ ok: true });
  });

  it("fails closed when multiple JSON payloads are present", () => {
    expect(() => parseSingleJsonObject(`First:
\`\`\`json
{"result":1}
\`\`\`
Second:
\`\`\`json
{"result":2}
\`\`\``)).toThrow("invalid or ambiguous fenced JSON");
  });

  it("rejects a fenced payload accompanied by another raw JSON object", () => {
    expect(() => parseSingleJsonObject(`Primary:
\`\`\`json
{"result":1}
\`\`\`
Conflicting: {"result":2}`)).toThrow("invalid or ambiguous fenced JSON");
  });

  it("does not salvage nested objects from an invalid fenced payload", () => {
    expect(() => parseSingleJsonObject(`\`\`\`json
{"outer":{"valid":true}
\`\`\``)).toThrow("invalid or ambiguous fenced JSON");
  });
});
