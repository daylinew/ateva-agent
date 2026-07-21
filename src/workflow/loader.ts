import { parse as parseYaml } from "yaml";

import { WorkflowDefinitionError } from "./errors.js";
import type { RoleDefinition, WorkflowDefinition } from "./types.js";
import {
  asRoleDefinition,
  asWorkflowDefinition,
  type WorkflowValidationOptions,
  validateRoleDefinition,
  validateWorkflowDefinition,
} from "./validation.js";

export type DefinitionFormat = "auto" | "yaml" | "json";

export function loadWorkflowDefinition(
  source: string,
  options: WorkflowValidationOptions & { format?: DefinitionFormat } = {},
): WorkflowDefinition {
  const value = parseDefinition(source, options.format ?? "auto");
  const issues = validateWorkflowDefinition(value, options);
  if (issues.length > 0) throw new WorkflowDefinitionError(issues);
  return asWorkflowDefinition(value);
}

export function loadRoleDefinition(
  source: string,
  format: DefinitionFormat = "auto",
): RoleDefinition {
  const value = parseDefinition(source, format);
  const issues = validateRoleDefinition(value);
  if (issues.length > 0) throw new WorkflowDefinitionError(issues);
  return asRoleDefinition(value);
}

export function parseDefinition(source: string, format: DefinitionFormat = "auto"): unknown {
  try {
    if (format === "json") return JSON.parse(source) as unknown;
    if (format === "yaml") return parseYaml(source) as unknown;

    const trimmed = source.trimStart();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      return JSON.parse(source) as unknown;
    }
    return parseYaml(source) as unknown;
  } catch (error) {
    throw new WorkflowDefinitionError([
      {
        code: "PARSE_ERROR",
        path: "$",
        message: error instanceof Error ? error.message : "Unable to parse definition",
      },
    ]);
  }
}

