export type LspOperation = "diagnostics" | "definition" | "references" | "hover";

export interface LspServerDefinition {
  id: string;
  command: string;
  args: readonly string[];
  extensions: readonly string[];
  languageId: string;
  languageIds?: Readonly<Record<string, string>>;
  initializationOptions?: unknown;
}

export interface LspServerConfig {
  command?: string;
  args?: readonly string[];
  extensions?: readonly string[];
  languageId?: string;
  languageIds?: Readonly<Record<string, string>>;
  initializationOptions?: unknown;
  disabled?: boolean;
}

export interface LspConfigDocument {
  servers: Readonly<Record<string, LspServerConfig>>;
}

export interface LspQuery {
  operation: LspOperation;
  path: string;
  line?: number;
  character?: number;
  includeDeclaration?: boolean;
  server?: string;
  signal?: AbortSignal;
}

export interface LspQueryResult {
  operation: LspOperation;
  server: string;
  path: string;
  result: unknown;
}

export interface LspServerStatus extends LspServerDefinition {
  source: "built-in" | "user";
}