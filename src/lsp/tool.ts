import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { LspClientManager } from "./manager.js";
import type { LspQueryResult } from "./types.js";

const LspParameters = Type.Object(
  {
    operation: Type.Union([
      Type.Literal("diagnostics"),
      Type.Literal("definition"),
      Type.Literal("references"),
      Type.Literal("hover"),
    ]),
    path: Type.String({ minLength: 1, description: "Workspace-relative source file path" }),
    line: Type.Optional(Type.Integer({ minimum: 1, description: "1-based line number" })),
    character: Type.Optional(Type.Integer({ minimum: 1, description: "1-based character position" })),
    includeDeclaration: Type.Optional(Type.Boolean()),
    server: Type.Optional(Type.String({ minLength: 1, description: "Configured LSP server id" })),
  },
  { additionalProperties: false },
);

export interface LspToolDetails {
  query: LspQueryResult;
}

export function createLspTool(manager: LspClientManager) {
  return defineTool<typeof LspParameters, LspToolDetails>({
    name: "lsp",
    label: "ATEVA Agent Language Intelligence",
    description:
      "Query a configured Language Server Protocol server for compiler-grade diagnostics, definitions, references, or hover information. Lines and character positions are 1-based.",
    promptSnippet:
      "Use the lsp tool for language-aware diagnostics, symbol definitions, references, and hover types when a matching language server is installed.",
    promptGuidelines: [
      "Prefer diagnostics after edits when a matching language server is available.",
      "Use definition and references instead of text search when semantic symbol identity matters.",
      "Treat missing language-server executables as an environment limitation and report the exact server id.",
    ],
    parameters: LspParameters,
    executionMode: "sequential",
    async execute(_toolCallId, params, signal) {
      const query = await manager.query({
        operation: params.operation,
        path: params.path,
        ...(params.line !== undefined ? { line: params.line } : {}),
        ...(params.character !== undefined ? { character: params.character } : {}),
        ...(params.includeDeclaration !== undefined
          ? { includeDeclaration: params.includeDeclaration }
          : {}),
        ...(params.server ? { server: params.server } : {}),
        ...(signal ? { signal } : {}),
      });
      return {
        content: [{ type: "text", text: JSON.stringify(query, null, 2) }],
        details: { query },
      };
    },
  });
}