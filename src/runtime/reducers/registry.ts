import {
  collapseBlankLinesStage,
  deduplicateStage,
  filterProgressStage,
  stripAnsiStage,
  truncateStage,
} from "./stages.js";
import {
  dotnetBuildReducer,
  dotnetTestReducer,
  gitReducer,
  kubectlReducer,
  packageManagerReducer,
  tscReducer,
} from "./specialized.js";
import {
  combineOutput,
  createCompressionResult,
  DEFAULT_COMPRESSION_OPTIONS,
  type CommandInvocation,
  type CommandOutput,
  type CompressionOptions,
  type CompressionResult,
  type OutputReducer,
} from "./types.js";

const genericReducer: OutputReducer = {
  id: "generic",
  canHandle() {
    return true;
  },
  compress(_invocation, output, options) {
    const combined = combineOutput(output);
    let text = combined;
    const stagesApplied: string[] = [];
    const stages = [
      ["strip-ansi", stripAnsiStage],
      ["collapse-blank-lines", collapseBlankLinesStage],
      ["filter-progress", filterProgressStage],
      ["deduplicate", deduplicateStage],
    ] as const;

    for (const [id, apply] of stages) {
      const next = apply(text);
      if (next.length <= text.length) {
        text = next;
        stagesApplied.push(id);
      }
    }

    const truncated = truncateStage(text, options);
    if (truncated.text.length <= text.length) {
      text = truncated.text;
      stagesApplied.push("truncate");
    }
    return createCompressionResult(
      text,
      combined,
      "generic",
      stagesApplied,
      truncated.wasTruncated,
    );
  },
};

/** Ordered exactly like Hypa's DI registration; generic must remain last. */
export const COMMAND_OUTPUT_REDUCERS: readonly OutputReducer[] = [
  gitReducer,
  dotnetBuildReducer,
  dotnetTestReducer,
  tscReducer,
  kubectlReducer,
  packageManagerReducer,
  genericReducer,
];

export interface RunCommandReducerRequest {
  invocation: CommandInvocation;
  output: CommandOutput;
  options?: Partial<CompressionOptions>;
}

export function runCommandReducer(request: RunCommandReducerRequest): CompressionResult {
  const options: CompressionOptions = {
    ...DEFAULT_COMPRESSION_OPTIONS,
    ...request.options,
  };
  const reducer = COMMAND_OUTPUT_REDUCERS.find((candidate) =>
    candidate.canHandle(request.invocation)
  );
  if (!reducer) throw new Error("The generic command-output reducer is not registered.");
  return reducer.compress(request.invocation, request.output, options);
}

/**
 * Parse the leading simple command for Ateva's shell hooks. The reducers remain
 * independently callable with a structured invocation, so shell syntax does
 * not leak into their behavior.
 */
export function parseShellCommandInvocation(command: string): CommandInvocation {
  const tokens = tokenizeLeadingSimpleCommand(command);
  let offset = 0;
  while (tokens[offset] && isEnvironmentAssignment(tokens[offset] ?? "")) offset += 1;
  if (tokens[offset]?.toLowerCase() === "env") {
    offset += 1;
    while (tokens[offset]?.startsWith("-")) offset += 1;
    while (tokens[offset] && isEnvironmentAssignment(tokens[offset] ?? "")) offset += 1;
  }
  if (tokens[offset] === "&" || tokens[offset]?.toLowerCase() === "command") offset += 1;

  return {
    executable: tokens[offset] ?? "",
    arguments: tokens.slice(offset + 1),
    originalCommand: command,
  };
}

function tokenizeLeadingSimpleCommand(command: string): string[] {
  const tokens: string[] = [];
  let token = "";
  let quote: "'" | '"' | undefined;
  let escaped = false;
  const push = (): void => {
    if (token.length > 0) tokens.push(token);
    token = "";
  };

  for (let index = 0; index < command.length; index += 1) {
    const character = command[index] ?? "";
    if (escaped) {
      token += character;
      escaped = false;
      continue;
    }
    if (character === "\\" && quote !== "'") {
      const next = command[index + 1] ?? "";
      const nextCode = next.charCodeAt(0);
      const escapesInsideDoubleQuotes = quote === '"' &&
        (["$", '"'].includes(next) || [10, 13, 92, 96].includes(nextCode));
      const escapesOutsideQuotes = quote === undefined &&
        ((next.length > 0 && next.trim().length === 0) ||
          ["'", '"', "|", "&", ";"].includes(next) ||
          nextCode === 92);
      if (escapesInsideDoubleQuotes || escapesOutsideQuotes) {
        escaped = true;
        continue;
      }
      token += character;
      continue;
    }
    if (quote) {
      if (character === quote) quote = undefined;
      else token += character;
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      continue;
    }
    if (character === "\n" || character === "\r" || character === ";" || character === "|") {
      push();
      break;
    }
    if (character === "&") {
      if (tokens.length === 0 && token.length === 0) {
        tokens.push("&");
        continue;
      }
      push();
      break;
    }
    if (/\s/u.test(character)) push();
    else token += character;
  }
  push();
  return tokens;
}

function isEnvironmentAssignment(token: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/u.test(token);
}
