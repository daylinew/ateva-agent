import { readFile, readdir } from "node:fs/promises";
import { extname, join } from "node:path";

import { parse as parseYaml } from "yaml";

import { BUILTIN_AGENT_PROFILES } from "./builtins.js";
import type { AgentProfile, AgentProfileDocument } from "./types.js";

export interface RegisterAgentProfileOptions {
  /** Replace an existing profile intentionally. Duplicate registration is rejected by default. */
  readonly override?: boolean;
}

export class AgentRegistry {
  readonly #profiles = new Map<string, AgentProfile>();

  constructor(profiles: readonly AgentProfile[] = BUILTIN_AGENT_PROFILES) {
    for (const profile of profiles) this.register(profile);
  }

  register(profile: AgentProfile, options: RegisterAgentProfileOptions = {}): void {
    validateProfile(profile);
    if (this.#profiles.has(profile.id) && options.override !== true) {
      throw new Error(
        `Agent profile "${profile.id}" is already registered. Pass { override: true } to replace it intentionally.`,
      );
    }
    this.#profiles.set(profile.id, freezeProfile(profile));
  }

  get(id: string): AgentProfile | undefined {
    return this.#profiles.get(id);
  }

  require(id: string): AgentProfile {
    const profile = this.get(id);
    if (!profile) throw new Error(`Unknown ATEVA Agent profile: ${id}`);
    return profile;
  }

  list(): AgentProfile[] {
    return [...this.#profiles.values()].sort((left, right) => left.id.localeCompare(right.id));
  }

  async loadDirectory(directory: string): Promise<number> {
    let entries: string[];
    try {
      entries = await readdir(directory);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return 0;
      throw error;
    }

    let loaded = 0;
    for (const name of entries.sort()) {
      if (![".yaml", ".yml", ".json"].includes(extname(name).toLowerCase())) continue;
      const path = join(directory, name);
      const text = await readFile(path, "utf8");
      const document = (extname(name).toLowerCase() === ".json" ? JSON.parse(text) : parseYaml(text)) as unknown;
      this.register(fromDocument(document, path));
      loaded += 1;
    }
    return loaded;
  }
}

function fromDocument(value: unknown, source: string): AgentProfile {
  if (!isRecord(value) || value.apiVersion !== "ateva-agent/v1" || value.kind !== "AgentProfile") {
    throw new Error(`Invalid ATEVA Agent profile document: ${source}`);
  }
  const document = value as unknown as AgentProfileDocument;
  const profile: AgentProfile = {
    id: document.metadata?.name,
    displayName: document.metadata?.displayName,
    description: document.spec?.description,
    systemPrompt: document.spec?.systemPrompt,
    tools: document.spec?.tools ?? ["read", "grep", "find", "ls"],
    timeoutMs: document.spec?.timeoutMs ?? 300_000,
    ...(document.spec?.model !== undefined ? { model: document.spec.model } : {}),
    ...(document.spec?.thinkingLevel ? { thinkingLevel: document.spec.thinkingLevel } : {}),
    ...(document.spec?.contextPolicy !== undefined
      ? { contextPolicy: document.spec.contextPolicy }
      : {}),
  };
  validateProfile(profile);
  return profile;
}

function validateProfile(profile: AgentProfile): void {
  if (!/^[a-z][a-z0-9-]{1,63}$/.test(profile.id)) throw new Error(`Invalid agent profile id: ${profile.id}`);
  if (!profile.displayName?.trim()) throw new Error(`Agent ${profile.id} must define displayName.`);
  if (!profile.description?.trim()) throw new Error(`Agent ${profile.id} must define description.`);
  if (!profile.systemPrompt?.trim()) throw new Error(`Agent ${profile.id} must define systemPrompt.`);
  if (profile.model !== undefined) {
    if (typeof profile.model !== "string") {
      throw new Error(`Agent ${profile.id} model must use the form provider/model.`);
    }
    const model = profile.model.trim();
    const separator = model.indexOf("/");
    const provider = separator > 0 ? model.slice(0, separator).trim() : "";
    const modelId = separator > 0 ? model.slice(separator + 1).trim() : "";
    if (!provider || !modelId || model !== `${provider}/${modelId}`) {
      throw new Error(`Agent ${profile.id} model must use the form provider/model.`);
    }
  }
  validateContextPolicy(profile);
  if (!Array.isArray(profile.tools) || profile.tools.some((tool) => typeof tool !== "string" || !tool.trim())) {
    throw new Error(`Agent ${profile.id} has invalid tools.`);
  }
  if (!Number.isInteger(profile.timeoutMs) || profile.timeoutMs <= 0) {
    throw new Error(`Agent ${profile.id} has invalid timeoutMs.`);
  }
}

function validateContextPolicy(profile: AgentProfile): void {
  const policy = profile.contextPolicy;
  if (policy === undefined) return;
  if (!isRecord(policy)) {
    throw new Error(`Agent ${profile.id} contextPolicy must be an object.`);
  }
  const unknownKeys = Object.keys(policy).filter((key) => key !== "projectRules");
  if (unknownKeys.length > 0) {
    throw new Error(`Agent ${profile.id} contextPolicy has unknown field: ${unknownKeys[0]}.`);
  }
  if (policy.projectRules === undefined) return;
  if (
    !Array.isArray(policy.projectRules) ||
    policy.projectRules.some((path) => typeof path !== "string" || !path.trim())
  ) {
    throw new Error(`Agent ${profile.id} contextPolicy.projectRules must be an array of non-empty paths.`);
  }
  if (policy.projectRules.length > 16) {
    throw new Error(`Agent ${profile.id} contextPolicy.projectRules accepts a maximum of 16 files.`);
  }
  if (new Set(policy.projectRules).size !== policy.projectRules.length) {
    throw new Error(`Agent ${profile.id} contextPolicy.projectRules must not contain duplicates.`);
  }
}

function freezeProfile(profile: AgentProfile): AgentProfile {
  const contextPolicy = profile.contextPolicy
    ? Object.freeze({
        ...(profile.contextPolicy.projectRules
          ? { projectRules: Object.freeze([...profile.contextPolicy.projectRules]) }
          : {}),
      })
    : undefined;
  return Object.freeze({
    ...profile,
    tools: Object.freeze([...profile.tools]),
    ...(contextPolicy ? { contextPolicy } : {}),
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
