import { readFile } from "node:fs/promises";

import type {
  LspConfigDocument,
  LspServerConfig,
  LspServerDefinition,
  LspServerStatus,
} from "./types.js";

const BUILTIN_SERVERS: readonly LspServerDefinition[] = [
  {
    id: "typescript",
    command: "typescript-language-server",
    args: ["--stdio"],
    extensions: [".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"],
    languageId: "typescript",
    languageIds: {
      ".tsx": "typescriptreact",
      ".js": "javascript",
      ".jsx": "javascriptreact",
      ".mjs": "javascript",
      ".cjs": "javascript",
    },
  },
  {
    id: "python",
    command: "pyright-langserver",
    args: ["--stdio"],
    extensions: [".py", ".pyi"],
    languageId: "python",
  },
  {
    id: "clangd",
    command: "clangd",
    args: [],
    extensions: [".c", ".h", ".cc", ".cpp", ".cxx", ".hh", ".hpp", ".hxx"],
    languageId: "cpp",
    languageIds: { ".c": "c" },
  },
  {
    id: "rust",
    command: "rust-analyzer",
    args: [],
    extensions: [".rs"],
    languageId: "rust",
  },
  {
    id: "go",
    command: "gopls",
    args: [],
    extensions: [".go"],
    languageId: "go",
  },
];

export async function loadLspServerDefinitions(configFile: string): Promise<readonly LspServerStatus[]> {
  const definitions = new Map<string, LspServerStatus>(
    BUILTIN_SERVERS.map((server) => [server.id, { ...server, source: "built-in" as const }]),
  );
  const document = await readLspConfig(configFile);
  if (!document) return [...definitions.values()];

  for (const [id, override] of Object.entries(document.servers)) {
    if (override.disabled) {
      definitions.delete(id);
      continue;
    }
    const base = definitions.get(id);
    definitions.set(id, mergeServerDefinition(id, base, override));
  }
  return [...definitions.values()];
}

export function parseLspConfig(value: unknown): LspConfigDocument {
  if (!isRecord(value)) throw new Error("ATEVA Agent lsp.json must contain a JSON object.");
  if (!isRecord(value.servers)) {
    throw new Error("ATEVA Agent lsp.json must contain a 'servers' object.");
  }
  const servers: Record<string, LspServerConfig> = {};
  for (const [id, raw] of Object.entries(value.servers)) {
    if (!id.trim()) throw new Error("ATEVA Agent LSP server ids must be non-empty.");
    if (!isRecord(raw)) throw new Error(`ATEVA Agent LSP server '${id}' must be an object.`);
    assertOptionalString(raw.command, `${id}.command`);
    assertOptionalString(raw.languageId, `${id}.languageId`);
    assertOptionalLanguageIds(raw.languageIds, `${id}.languageIds`);
    assertOptionalStringArray(raw.args, `${id}.args`);
    assertOptionalStringArray(raw.extensions, `${id}.extensions`);
    if (raw.disabled !== undefined && typeof raw.disabled !== "boolean") {
      throw new Error(`ATEVA Agent LSP setting '${id}.disabled' must be a boolean.`);
    }
    servers[id] = {
      ...(typeof raw.command === "string" ? { command: raw.command.trim() } : {}),
      ...(Array.isArray(raw.args) ? { args: raw.args.map(String) } : {}),
      ...(Array.isArray(raw.extensions)
        ? { extensions: raw.extensions.map((item) => normalizeExtension(String(item))) }
        : {}),
      ...(typeof raw.languageId === "string" ? { languageId: raw.languageId.trim() } : {}),
      ...(isRecord(raw.languageIds)
        ? {
            languageIds: Object.fromEntries(
              Object.entries(raw.languageIds).map(([extension, languageId]) => [
                normalizeExtension(extension),
                String(languageId).trim(),
              ]),
            ),
          }
        : {}),
      ...("initializationOptions" in raw ? { initializationOptions: raw.initializationOptions } : {}),
      ...(typeof raw.disabled === "boolean" ? { disabled: raw.disabled } : {}),
    };
  }
  return { servers };
}

async function readLspConfig(configFile: string): Promise<LspConfigDocument | undefined> {
  try {
    return parseLspConfig(JSON.parse(await readFile(configFile, "utf8")) as unknown);
  } catch (error) {
    if (isNotFound(error)) return undefined;
    if (error instanceof SyntaxError) {
      throw new Error(`ATEVA Agent could not parse lsp.json: ${error.message}`);
    }
    throw error;
  }
}

function mergeServerDefinition(
  id: string,
  base: LspServerStatus | undefined,
  override: LspServerConfig,
): LspServerStatus {
  const command = override.command ?? base?.command;
  const extensions = override.extensions ?? base?.extensions;
  const languageId = override.languageId ?? base?.languageId;
  if (!command) throw new Error(`ATEVA Agent LSP server '${id}' requires a command.`);
  if (!extensions?.length) {
    throw new Error(`ATEVA Agent LSP server '${id}' requires at least one extension.`);
  }
  if (!languageId) throw new Error(`ATEVA Agent LSP server '${id}' requires a languageId.`);
  return {
    id,
    command,
    args: override.args ?? base?.args ?? [],
    extensions: extensions.map(normalizeExtension),
    languageId,
    ...(override.languageIds !== undefined
      ? { languageIds: override.languageIds }
      : base?.languageIds !== undefined
        ? { languageIds: base.languageIds }
        : {}),
    ...(override.initializationOptions !== undefined
      ? { initializationOptions: override.initializationOptions }
      : base?.initializationOptions !== undefined
        ? { initializationOptions: base.initializationOptions }
        : {}),
    source: "user",
  };
}

function normalizeExtension(extension: string): string {
  const trimmed = extension.trim().toLowerCase();
  if (!trimmed) throw new Error("ATEVA Agent LSP file extensions must be non-empty.");
  return trimmed.startsWith(".") ? trimmed : `.${trimmed}`;
}

function assertOptionalString(value: unknown, name: string): void {
  if (value !== undefined && (typeof value !== "string" || !value.trim())) {
    throw new Error(`ATEVA Agent LSP setting '${name}' must be a non-empty string.`);
  }
}

function assertOptionalLanguageIds(value: unknown, name: string): void {
  if (value === undefined) return;
  if (!isRecord(value) || Object.keys(value).length === 0) {
    throw new Error(`ATEVA Agent LSP setting '${name}' must be a non-empty object.`);
  }
  for (const [extension, languageId] of Object.entries(value)) {
    if (!extension.trim() || typeof languageId !== "string" || !languageId.trim()) {
      throw new Error(`ATEVA Agent LSP setting '${name}' must map extensions to language ids.`);
    }
  }
}
function assertOptionalStringArray(value: unknown, name: string): void {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.length === 0 || value.some((item) => typeof item !== "string" || !item.trim())) {
    throw new Error(`ATEVA Agent LSP setting '${name}' must be a non-empty string array.`);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNotFound(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}