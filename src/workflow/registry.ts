import type { RoleDefinition, RoleRegistry } from "./types.js";

export class InMemoryRoleRegistry implements RoleRegistry {
  readonly #roles = new Map<string, RoleDefinition>();

  constructor(roles: Iterable<RoleDefinition> = []) {
    for (const role of roles) this.set(role);
  }

  get(roleId: string): RoleDefinition | undefined {
    return this.#roles.get(roleId);
  }

  has(roleId: string): boolean {
    return this.#roles.has(roleId);
  }

  set(role: RoleDefinition): void {
    const snapshot = deepFreeze(structuredClone(role));
    this.#roles.set(snapshot.metadata.name, snapshot);
  }
}

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  return Object.freeze(value);
}

