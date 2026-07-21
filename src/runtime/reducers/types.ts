// Behavioral port of Hypa's command-output reducers at upstream commit
// 9d33c839776a603b9e1987853ee08b00329f1d73. This module has no Hypa runtime
// dependency; the commit is recorded solely for technical provenance.

export interface CommandInvocation {
  executable: string;
  arguments: readonly string[];
  originalCommand?: string;
}

export interface CommandOutput {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface CompressionOptions {
  maxHeadLines: number;
  maxTailLines: number;
  maxTotalLines: number;
  smallOutputThreshold: number;
}

export const DEFAULT_COMPRESSION_OPTIONS: Readonly<CompressionOptions> = {
  maxHeadLines: 80,
  maxTailLines: 80,
  maxTotalLines: 500,
  smallOutputThreshold: 50,
};

export type CommandReducerId =
  | "passthrough"
  | "git-status"
  | "git-diff"
  | "git-diff-stat"
  | "git-log"
  | "dotnet-build"
  | "dotnet-test"
  | "tsc"
  | "kubectl-get"
  | "kubectl-describe"
  | "pkg-manager"
  | "generic";

export interface CompressionResult {
  text: string;
  originalTokens: number;
  compressedTokens: number;
  reducerId: CommandReducerId;
  stagesApplied: readonly string[];
  wasTruncated: boolean;
}

export interface OutputReducer {
  readonly id: string;
  canHandle(invocation: CommandInvocation): boolean;
  compress(
    invocation: CommandInvocation,
    output: CommandOutput,
    options: Readonly<CompressionOptions>,
  ): CompressionResult;
}

export function estimateTokens(text: string): number {
  return Math.max(1, Math.floor(text.length / 4));
}

export function combineOutput(output: CommandOutput): string {
  return output.stdout + (output.stderr.length > 0 ? "\n" + output.stderr : "");
}

export function createCompressionResult(
  text: string,
  originalText: string,
  reducerId: CommandReducerId,
  stagesApplied: readonly string[],
  wasTruncated: boolean,
  compressedTokens = estimateTokens(text),
): CompressionResult {
  return {
    text,
    originalTokens: estimateTokens(originalText),
    compressedTokens,
    reducerId,
    stagesApplied,
    wasTruncated,
  };
}

export function createPassthroughResult(
  text: string,
  tokens = estimateTokens(text),
): CompressionResult {
  return {
    text,
    originalTokens: tokens,
    compressedTokens: tokens,
    reducerId: "passthrough",
    stagesApplied: [],
    wasTruncated: false,
  };
}
