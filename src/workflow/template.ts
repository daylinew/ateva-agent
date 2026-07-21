import { WorkflowExecutionError } from "./errors.js";
import type { JsonValue, StepOutput, StepResult } from "./types.js";

export type TemplateReference =
  | { kind: "input"; name: string; raw: string }
  | {
      kind: "step";
      stepId: string;
      property: "output" | "uri";
      raw: string;
    };

const TEMPLATE_PATTERN = /{{\s*([^{}]+?)\s*}}/g;
const INPUT_PATTERN = /^inputs\.([A-Za-z][A-Za-z0-9_-]*)$/;
const STEP_PATTERN =
  /^steps\.([A-Za-z][A-Za-z0-9_-]*)\.(output|uri)$/;

export function parseTemplateReferences(template: string): TemplateReference[] {
  const references: TemplateReference[] = [];

  for (const match of template.matchAll(TEMPLATE_PATTERN)) {
    const expression = match[1];
    const raw = match[0];
    if (expression === undefined || raw === undefined) continue;

    const input = INPUT_PATTERN.exec(expression);
    if (input?.[1] !== undefined) {
      references.push({ kind: "input", name: input[1], raw });
      continue;
    }

    const step = STEP_PATTERN.exec(expression);
    if (step?.[1] !== undefined && step[2] !== undefined) {
      references.push({
        kind: "step",
        stepId: step[1],
        property: step[2] as "output" | "uri",
        raw,
      });
      continue;
    }

    throw new WorkflowExecutionError(
      "TEMPLATE_REFERENCE_INVALID",
      `Unsupported template reference: ${raw}`,
    );
  }

  return references;
}

export function renderTemplate(
  template: string,
  inputs: Readonly<Record<string, JsonValue>>,
  steps: ReadonlyMap<string, StepResult>,
): { text: string; consumedOutputs: StepOutput[] } {
  const consumedOutputs: StepOutput[] = [];
  const consumedUris = new Set<string>();

  const text = template.replace(TEMPLATE_PATTERN, (raw: string, expression: string) => {
    const input = INPUT_PATTERN.exec(expression.trim());
    if (input?.[1] !== undefined) {
      if (!Object.prototype.hasOwnProperty.call(inputs, input[1])) {
        throw new WorkflowExecutionError(
          "TEMPLATE_REFERENCE_MISSING",
          `Input '${input[1]}' is not available`,
        );
      }
      return stringifyTemplateValue(inputs[input[1]] as JsonValue);
    }

    const step = STEP_PATTERN.exec(expression.trim());
    if (step?.[1] !== undefined && step[2] !== undefined) {
      const result = steps.get(step[1]);
      if (result?.output === undefined) {
        throw new WorkflowExecutionError(
          "TEMPLATE_REFERENCE_MISSING",
          `Output for step '${step[1]}' is not available`,
        );
      }
      if (!consumedUris.has(result.output.uri)) {
        consumedUris.add(result.output.uri);
        consumedOutputs.push(result.output);
      }
      return step[2] === "uri"
        ? result.output.uri
        : stringifyTemplateValue(result.output.value);
    }

    throw new WorkflowExecutionError(
      "TEMPLATE_REFERENCE_INVALID",
      `Unsupported template reference: ${raw}`,
    );
  });

  return { text, consumedOutputs };
}

export function stableStringify(value: JsonValue): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => stableStringify(entry)).join(",")}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key] as JsonValue)}`)
    .join(",")}}`;
}

function stringifyTemplateValue(value: JsonValue | string): string {
  return typeof value === "string" ? value : stableStringify(value);
}

