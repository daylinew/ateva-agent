import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { SubagentOrchestrator } from "./orchestrator.js";
import type { SubagentRunResult, SubagentTask } from "./types.js";

const NonEmptyString = Type.String({ minLength: 1 });
const StringList = Type.Array(NonEmptyString, { minItems: 1, maxItems: 32 });
const ScopeSchema = Type.Object(
  {
    paths: Type.Optional(StringList),
    symbols: Type.Optional(StringList),
  },
  { additionalProperties: false },
);
const ContextReferenceSchema = Type.Object(
  {
    kind: Type.Union([
      Type.Literal("file"),
      Type.Literal("symbol"),
      Type.Literal("workflow-output"),
      Type.Literal("note"),
    ]),
    value: NonEmptyString,
  },
  { additionalProperties: false },
);
const TaskPacketSchema = Type.Object(
  {
    objective: Type.String({ minLength: 1, maxLength: 16_384 }),
    scope: Type.Optional(ScopeSchema),
    constraints: Type.Optional(StringList),
    contextRefs: Type.Optional(
      Type.Array(ContextReferenceSchema, { minItems: 1, maxItems: 32 }),
    ),
    acceptanceCriteria: Type.Optional(StringList),
  },
  { additionalProperties: false },
);
const JsonFieldTypeSchema = Type.Union([
  Type.Literal("string"),
  Type.Literal("number"),
  Type.Literal("integer"),
  Type.Literal("boolean"),
  Type.Literal("object"),
  Type.Literal("array"),
  Type.Literal("null"),
]);
const JsonFieldContractSchema = Type.Object(
  { type: JsonFieldTypeSchema },
  { additionalProperties: false },
);
const OutputContractSchema = Type.Union([
  Type.Object({ format: Type.Literal("text") }, { additionalProperties: false }),
  Type.Object(
    {
      format: Type.Literal("json"),
      required: Type.Optional(Type.Array(NonEmptyString, { maxItems: 32 })),
      properties: Type.Optional(
        Type.Record(Type.String(), JsonFieldContractSchema, { maxProperties: 32 }),
      ),
      additionalProperties: Type.Optional(Type.Boolean()),
    },
    { additionalProperties: false },
  ),
]);

const TaskSchema = Type.Object(
  {
    agent: Type.String({ description: "ATEVA Agent profile id", minLength: 1 }),
    task: Type.Optional(Type.String({ description: "Legacy objective shorthand", minLength: 1 })),
    packet: Type.Optional(TaskPacketSchema),
    outputContract: Type.Optional(OutputContractSchema),
    cwd: Type.Optional(Type.String({ description: "Workspace-relative child directory" })),
    timeoutMs: Type.Optional(Type.Integer({ minimum: 1, maximum: 86_400_000 })),
  },
  { additionalProperties: false },
);

const SubagentSchema = Type.Object(
  {
    agent: Type.Optional(Type.String({ description: "Agent profile for single mode" })),
    task: Type.Optional(Type.String({ description: "Legacy objective shorthand for single mode" })),
    packet: Type.Optional(TaskPacketSchema),
    outputContract: Type.Optional(OutputContractSchema),
    cwd: Type.Optional(
      Type.String({ description: "Workspace-relative child directory for single mode" }),
    ),
    timeoutMs: Type.Optional(Type.Integer({ minimum: 1, maximum: 86_400_000 })),
    tasks: Type.Optional(Type.Array(TaskSchema, { minItems: 1, maxItems: 8 })),
    chain: Type.Optional(Type.Array(TaskSchema, { minItems: 1, maxItems: 64 })),
  },
  { additionalProperties: false },
);

export interface SubagentToolDetails {
  result?: SubagentRunResult;
}

function formatToolFailure(result: SubagentRunResult): string {
  const failures = result.results
    .filter((item) => item.status !== "succeeded")
    .map(
      (item) =>
        `[${item.agent}] ${item.status}: ${item.error ?? "Subagent returned no error details."}`,
    );
  const context = result.mode === "single" || !result.output ? [] : [result.output];
  return [`Subagent ${result.mode} execution failed.`, ...failures, ...context].join("\n\n");
}

export function createSubagentTool(orchestrator: SubagentOrchestrator) {
  return defineTool<typeof SubagentSchema, SubagentToolDetails>({
    name: "subagent",
    label: "ATEVA Agent Subagent",
    description:
      "Delegate isolated work to ATEVA Agent profiles. Provide exactly one mode: agent plus task/packet, tasks for parallel work, or chain for sequential work. Chain packet fields may use {previous}.",
    promptSnippet:
      "Delegate isolated read, implementation, review, or verification work to ATEVA Agent subagents.",
    promptGuidelines: [
      "Prefer packet with objective, scope, constraints, contextRefs, and acceptanceCriteria for auditable delegation.",
      "Use contextRefs for repository files, symbols, notes, or workflow outputs; no RAG knowledge source is available in this phase.",
      "Use parallel mode only for independent tasks.",
      "Use chain mode when a later task consumes earlier output through {previous}.",
      "For JSON outputContract, return exactly one JSON object with no Markdown wrapper or extra prose.",
      "Do not delegate recursively unless it materially reduces context or separates independent expertise.",
    ],
    parameters: SubagentSchema,
    executionMode: "sequential",
    async execute(_toolCallId, params, signal, onUpdate) {
      const hasSingleFields =
        params.agent !== undefined ||
        params.task !== undefined ||
        params.packet !== undefined ||
        params.outputContract !== undefined ||
        params.cwd !== undefined ||
        params.timeoutMs !== undefined;
      const hasParallel = params.tasks !== undefined;
      const hasChain = params.chain !== undefined;
      if (Number(hasSingleFields) + Number(hasParallel) + Number(hasChain) !== 1) {
        throw new Error("Provide exactly one subagent mode: agent plus task/packet, tasks, or chain.");
      }
      if (hasSingleFields) {
        if (!params.agent?.trim()) {
          throw new Error("Single subagent mode requires an agent profile.");
        }
        if (Number(params.task !== undefined) + Number(params.packet !== undefined) !== 1) {
          throw new Error("Single subagent mode requires exactly one of task or packet.");
        }
      }

      const progress = (label: string, result?: SubagentRunResult) => {
        onUpdate?.({
          content: [{ type: "text", text: label }],
          details: result ? { result } : {},
        });
      };
      const runOptions = {
        ...(signal ? { signal } : {}),
        onProgress: (event: { type: string; result?: unknown }) => {
          if (event.type === "subagent.completed") progress("Subagent task completed.");
        },
      };

      let result: SubagentRunResult;
      if (hasSingleFields && params.agent) {
        const task: SubagentTask = {
          agent: params.agent,
          ...(params.task !== undefined ? { task: params.task } : { packet: params.packet! }),
          ...(params.outputContract !== undefined
            ? { outputContract: params.outputContract }
            : {}),
          ...(params.cwd ? { cwd: params.cwd } : {}),
          ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
        };
        result = await orchestrator.single(task, runOptions);
      } else if (hasParallel && params.tasks) {
        result = await orchestrator.parallel(params.tasks, runOptions);
      } else if (params.chain) {
        result = await orchestrator.chain(params.chain, runOptions);
      } else {
        throw new Error("Invalid subagent parameters.");
      }

      if (!result.succeeded) throw new Error(formatToolFailure(result));
      return {
        content: [{ type: "text", text: result.output || "(no output)" }],
        details: { result },
      };
    },
  });
}
