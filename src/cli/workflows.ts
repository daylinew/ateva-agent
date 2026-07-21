import { access, readFile, readdir } from "node:fs/promises";
import { basename, extname, join, resolve } from "node:path";

import type { AgentRegistry } from "../agents/registry.js";
import type { AtevaPaths } from "../config/paths.js";
import type { JsonValue, WorkflowDefinition } from "../workflow/types.js";
import { loadWorkflowDefinition } from "../workflow/loader.js";

const WORKFLOW_EXTENSIONS = new Set([".yaml", ".yml", ".json"]);

export interface WorkflowRecord {
  path: string;
  definition?: WorkflowDefinition;
  error?: string;
}

export async function discoverWorkflows(
  paths: AtevaPaths,
  cwd: string,
  registry: AgentRegistry,
  maxSteps: number,
): Promise<WorkflowRecord[]> {
  const directories = [paths.workflowsDir, join(cwd, ".ateva-agent", "workflows")];
  const records = new Map<string, WorkflowRecord>();
  for (const directory of directories) {
    for (const file of await listDefinitionFiles(directory)) {
      const record = await readWorkflow(file, registry, maxSteps);
      const key = record.definition?.metadata.name ?? basename(file, extname(file));
      // Global workflows win by name. Project workflows remain available by
      // explicit path but cannot silently shadow a trusted global workflow.
      if (!records.has(key)) records.set(key, record);
    }
  }
  return [...records.values()].sort((left, right) =>
    (left.definition?.metadata.name ?? left.path).localeCompare(
      right.definition?.metadata.name ?? right.path,
    ),
  );
}

export async function resolveWorkflow(
  reference: string,
  paths: AtevaPaths,
  cwd: string,
  registry: AgentRegistry,
  maxSteps: number,
): Promise<WorkflowRecord> {
  const direct = resolve(cwd, reference);
  if (await exists(direct)) return readWorkflow(direct, registry, maxSteps);

  const records = await discoverWorkflows(paths, cwd, registry, maxSteps);
  const match = records.find(
    (record) =>
      record.definition?.metadata.name === reference ||
      basename(record.path, extname(record.path)) === reference,
  );
  if (!match) throw new Error(`Unknown ATEVA Agent workflow: ${reference}`);
  return match;
}

export function parseWorkflowInputs(
  definition: WorkflowDefinition,
  entries: readonly string[],
): Record<string, JsonValue> {
  const values: Record<string, JsonValue> = {};
  for (const entry of entries) {
    const separator = entry.indexOf("=");
    if (separator < 1) throw new Error(`Workflow input must use name=value: ${entry}`);
    const name = entry.slice(0, separator);
    const raw = entry.slice(separator + 1);
    const declaredInputs = definition.spec.inputs;
    if (!declaredInputs || !Object.prototype.hasOwnProperty.call(declaredInputs, name)) {
      throw new Error(`Unknown workflow input: ${name}`);
    }
    const inputDefinition = declaredInputs[name];
    if (inputDefinition === undefined) throw new Error(`Unknown workflow input: ${name}`);
    values[name] = parseInputValue(name, raw, inputDefinition.type);
  }

  for (const [name, inputDefinition] of Object.entries(definition.spec.inputs ?? {})) {
    if (!Object.prototype.hasOwnProperty.call(values, name) && inputDefinition.default !== undefined) {
      values[name] = structuredClone(inputDefinition.default);
    }
    if (!Object.prototype.hasOwnProperty.call(values, name) && inputDefinition.required) {
      throw new Error(`Missing required workflow input: ${name}`);
    }
  }
  return values;
}

async function readWorkflow(
  path: string,
  registry: AgentRegistry,
  maxSteps: number,
): Promise<WorkflowRecord> {
  try {
    const source = await readFile(path, "utf8");
    return {
      path,
      definition: loadWorkflowDefinition(source, {
        maxSteps,
        roleExists: (roleId) => registry.get(roleId) !== undefined,
      }),
    };
  } catch (error) {
    return { path, error: error instanceof Error ? error.message : String(error) };
  }
}

async function listDefinitionFiles(directory: string): Promise<string[]> {
  try {
    const entries = await readdir(directory, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() && WORKFLOW_EXTENSIONS.has(extname(entry.name).toLowerCase()))
      .map((entry) => join(directory, entry.name))
      .sort();
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
    throw error;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function parseInputValue(
  name: string,
  raw: string,
  type: "string" | "number" | "boolean" | "json",
): JsonValue {
  if (type === "string") return raw;
  if (type === "number") {
    const value = Number(raw);
    if (!Number.isFinite(value)) throw new Error(`Workflow input ${name} must be a number.`);
    return value;
  }
  if (type === "boolean") {
    if (raw === "true") return true;
    if (raw === "false") return false;
    throw new Error(`Workflow input ${name} must be true or false.`);
  }
  try {
    return JSON.parse(raw) as JsonValue;
  } catch {
    throw new Error(`Workflow input ${name} must be valid JSON.`);
  }
}
