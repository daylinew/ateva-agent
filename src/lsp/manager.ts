import { resolve } from "node:path";

import { LspClient } from "./client.js";
import { loadLspServerDefinitions } from "./config.js";
import type {
  LspQuery,
  LspQueryResult,
  LspServerDefinition,
  LspServerStatus,
} from "./types.js";

export interface LspClientManagerOptions {
  cwd: string;
  configFile: string;
  env?: NodeJS.ProcessEnv;
}

export class LspClientManager {
  readonly #cwd: string;
  readonly #configFile: string;
  readonly #env: NodeJS.ProcessEnv;
  readonly #clients = new Map<string, LspClient>();
  #definitions: Promise<readonly LspServerStatus[]> | undefined;
  #disposed = false;

  constructor(options: LspClientManagerOptions) {
    this.#cwd = resolve(options.cwd);
    this.#configFile = options.configFile;
    this.#env = options.env ?? process.env;
  }

  async listServers(): Promise<readonly LspServerStatus[]> {
    this.#assertActive();
    this.#definitions ??= loadLspServerDefinitions(this.#configFile);
    return await this.#definitions;
  }

  async query(query: LspQuery): Promise<LspQueryResult> {
    this.#assertActive();
    const definitions = await this.listServers();
    const definition = selectServer(definitions, query.path, query.server);
    const line = query.line ?? 1;
    const character = query.character ?? 1;
    if (!Number.isInteger(line) || line < 1) {
      throw new Error("ATEVA Agent LSP line numbers are 1-based positive integers.");
    }
    if (!Number.isInteger(character) || character < 1) {
      throw new Error("ATEVA Agent LSP character positions are 1-based positive integers.");
    }
    let client = this.#clients.get(definition.id);
    if (!client) {
      client = new LspClient({ cwd: this.#cwd, definition, env: this.#env });
      this.#clients.set(definition.id, client);
    }
    const result = await client.query(
      query.operation,
      query.path,
      { line: line - 1, character: character - 1 },
      query.includeDeclaration ?? true,
      query.signal,
    );
    return {
      operation: query.operation,
      server: definition.id,
      path: resolve(this.#cwd, query.path),
      result,
    };
  }

  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    await Promise.all([...this.#clients.values()].map(async (client) => client.dispose()));
    this.#clients.clear();
  }

  #assertActive(): void {
    if (this.#disposed) throw new Error("ATEVA Agent LSP client manager is disposed.");
  }
}

function selectServer(
  definitions: readonly LspServerDefinition[],
  filePath: string,
  requestedId: string | undefined,
): LspServerDefinition {
  if (requestedId) {
    const requested = definitions.find((candidate) => candidate.id === requestedId);
    if (!requested) throw new Error(`ATEVA Agent LSP server '${requestedId}' is not configured.`);
    return requested;
  }
  const normalized = filePath.toLowerCase();
  const matches = definitions
    .flatMap((definition) => definition.extensions.map((extension) => ({ definition, extension })))
    .filter(({ extension }) => normalized.endsWith(extension.toLowerCase()))
    .sort((left, right) => right.extension.length - left.extension.length);
  const match = matches[0]?.definition;
  if (match) return match;
  throw new Error(
    `ATEVA Agent has no LSP server configured for '${filePath}'. Add one to lsp.json.`,
  );
}