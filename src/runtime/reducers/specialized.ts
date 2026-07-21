import {
  combineOutput,
  createCompressionResult,
  createPassthroughResult,
  estimateTokens,
  type CommandInvocation,
  type CommandOutput,
  type CompressionOptions,
  type CompressionResult,
  type OutputReducer,
} from "./types.js";

export const gitReducer: OutputReducer = {
  id: "git",
  canHandle(invocation) {
    return invocation.executable === "git" &&
      ["status", "diff", "log"].includes(invocation.arguments[0] ?? "");
  },
  compress(invocation, output) {
    const subcommand = invocation.arguments[0];
    if (subcommand === "status") return compressGitStatus(output);
    if (subcommand === "diff") return compressGitDiff(invocation, output);
    if (subcommand === "log") return compressGitLog(output);
    throw new Error(`Unexpected git sub-command: ${subcommand ?? ""}`);
  },
};

export const dotnetBuildReducer: OutputReducer = {
  id: "dotnet-build",
  canHandle(invocation) {
    return invocation.executable === "dotnet" && invocation.arguments[0] === "build";
  },
  compress(_invocation, output) {
    const combined = combineOutput(output);
    const kept = combined.split("\n").filter((line) =>
      /^\s*.+\(\d+,\d+\)\s*:\s*(error|warning)\s+[A-Z]{1,4}\d{3,5}\s*:/iu.test(line) ||
      /^Build (succeeded|FAILED)\./iu.test(line) ||
      /^\s*\d+\s+(Error|Warning)/iu.test(line) ||
      /^Time Elapsed/iu.test(line) ||
      /^\s+\S+\s+->/u.test(line)
    );
    const reduced = fallbackWhenEmpty(kept, combined);
    return createCompressionResult(
      reduced,
      combined,
      "dotnet-build",
      ["parse-diagnostics"],
      false,
    );
  },
};

export const dotnetTestReducer: OutputReducer = {
  id: "dotnet-test",
  canHandle(invocation) {
    return invocation.executable === "dotnet" && invocation.arguments[0] === "test";
  },
  compress(_invocation, output) {
    const combined = combineOutput(output);
    const lines = combined.split("\n");
    const kept: string[] = [];
    let inFailBlock = false;
    let inStackTrace = false;
    let seenFirstStackFrame = false;
    let assertionLineCount = 0;

    for (const line of lines) {
      if (/^\s*(Failed|X)\s+.+?\s+\[/iu.test(line)) {
        inFailBlock = true;
        inStackTrace = false;
        seenFirstStackFrame = false;
        assertionLineCount = 0;
        kept.push(line);
        continue;
      }
      if (!inFailBlock) continue;

      if (/^\s+Stack Trace:/iu.test(line)) {
        inStackTrace = true;
        seenFirstStackFrame = false;
        kept.push(line);
        continue;
      }
      if (inStackTrace) {
        if (!seenFirstStackFrame && /^\s+at\s+\S+/u.test(line)) {
          kept.push(line);
          seenFirstStackFrame = true;
        }
        if (line.trim().length === 0) {
          inFailBlock = false;
          inStackTrace = false;
        }
        continue;
      }
      if (/^\s+(Assert\.|Expected|Actual|Message:|System\.\w+Exception)/iu.test(line)) {
        if (assertionLineCount < 10) {
          kept.push(line);
          assertionLineCount += 1;
        }
        continue;
      }
      if (
        line.trim().length === 0 ||
        /^(Passed!|Failed!)\s+-\s+Failed:/iu.test(line)
      ) {
        inFailBlock = false;
      }
    }

    for (const line of lines) {
      if (
        /^Test run for/iu.test(line) ||
        /^(Passed!|Failed!)\s+-\s+Failed:/iu.test(line) ||
        /^\s+(Total|Passed|Failed|Skipped|Duration):/iu.test(line)
      ) {
        kept.push(line);
      }
    }

    const reduced = fallbackWhenEmpty(kept, combined);
    return createCompressionResult(
      reduced,
      combined,
      "dotnet-test",
      ["parse-failures", "parse-summary"],
      false,
    );
  },
};

export const tscReducer: OutputReducer = {
  id: "tsc",
  canHandle(invocation) {
    return invocation.executable === "tsc" ||
      (invocation.executable === "npx" && invocation.arguments[0] === "tsc");
  },
  compress(_invocation, output) {
    const combined = combineOutput(output);
    const kept: string[] = [];
    let lastFile: string | undefined;
    let previousWasDiagnostic = false;

    for (const line of combined.split("\n")) {
      const diagnostic = /^(.+)\(\d+,\d+\):\s+(error|warning)\s+TS\d+:/iu.exec(line);
      if (diagnostic) {
        const file = diagnostic[1] ?? "";
        if (file !== lastFile) {
          kept.push(`=== ${file} ===`);
          lastFile = file;
        }
        kept.push(line);
        previousWasDiagnostic = true;
        continue;
      }
      if (/^Found \d+ error/iu.test(line)) {
        kept.push(line);
        previousWasDiagnostic = false;
        continue;
      }
      if (previousWasDiagnostic && /^\s{2,}/u.test(line)) {
        kept.push(line);
        continue;
      }
      previousWasDiagnostic = false;
    }

    const reduced = fallbackWhenEmpty(kept, combined);
    return createCompressionResult(reduced, combined, "tsc", ["parse-diagnostics"], false);
  },
};

export const kubectlReducer: OutputReducer = {
  id: "kubectl",
  canHandle(invocation) {
    return invocation.executable === "kubectl" &&
      ["get", "describe"].includes(invocation.arguments[0] ?? "");
  },
  compress(invocation, output) {
    return invocation.arguments[0] === "get"
      ? compressKubectlGet(output)
      : compressKubectlDescribe(output);
  },
};

export const packageManagerReducer: OutputReducer = {
  id: "pkg-manager",
  canHandle(invocation) {
    let executable = invocation.executable;
    const separatorIndex = Math.max(executable.lastIndexOf("/"), executable.lastIndexOf("\\"));
    executable = executable.slice(separatorIndex + 1);
    const suffixIndex = executable.lastIndexOf(".");
    if (suffixIndex > 0 && /^\.(cmd|exe|bat)$/iu.test(executable.slice(suffixIndex))) {
      executable = executable.slice(0, suffixIndex);
    }
    return /^(npm|pnpm|yarn)$/iu.test(executable);
  },
  compress(_invocation, output, options) {
    const combined = combinePackageManagerOutput(output);
    const originalTokens = estimateTokens(combined);
    if (output.exitCode === 0 && originalTokens <= options.smallOutputThreshold) {
      return createPassthroughResult(combined.trimEnd(), originalTokens);
    }

    const kept = combined.split("\n").filter((line) =>
      /(^|\s)(npm (ERR!|error|warn)|ERR_PNPM|pnpm ERR!|Error:|error |warning |hint:)/iu.test(line) ||
      /\bpeer\b.*(conflict|unmet|incompatible)/iu.test(line) ||
      /(packages|dependencies).*(added|removed|updated|installed)/iu.test(line)
    );
    const reduced = fallbackWhenEmpty(kept, combined);
    return createCompressionResult(reduced, combined, "pkg-manager", ["parse-errors"], false);
  },
};

function compressGitStatus(output: CommandOutput): CompressionResult {
  const combined = combineOutput(output);
  const kept = combined.split("\n").filter((line) =>
    /^On branch |^HEAD detached/u.test(line) ||
    /^Your branch (is ahead|is behind|and .* have diverged)/u.test(line) ||
    /^You have unmerged paths|^both modified:/u.test(line) ||
    /^\t\S/u.test(line) ||
    /^(Changes to be committed:|Changes not staged for commit:|Untracked files:)/u.test(line)
  );
  const reduced = fallbackWhenEmpty(kept, combined);
  return createCompressionResult(reduced, combined, "git-status", ["parse-status"], false);
}

function compressGitDiff(
  invocation: CommandInvocation,
  output: CommandOutput,
): CompressionResult {
  const combined = combineOutput(output);
  if (invocation.arguments.includes("--stat")) {
    return createCompressionResult(
      combined.trimEnd(),
      combined,
      "git-diff-stat",
      [],
      false,
      estimateTokens(combined),
    );
  }

  const lines = combined.split("\n");
  const dropContext = lines.length > 150;
  const kept = lines.filter((line) =>
    /^diff --git /u.test(line) ||
    /^(--- a\/|\+\+\+ b\/)/u.test(line) ||
    /^@@/u.test(line) ||
    /^\+/u.test(line) ||
    /^-/u.test(line) ||
    !dropContext
  );
  return createCompressionResult(
    kept.join("\n").trimEnd(),
    combined,
    "git-diff",
    ["parse-diff"],
    dropContext,
  );
}

function compressGitLog(output: CommandOutput): CompressionResult {
  const combined = combineOutput(output);
  const kept: string[] = [];
  let inHeader = false;
  let seenBlankAfterDate = false;
  let subjectCaptured = false;

  for (const line of combined.split("\n")) {
    if (/^commit [0-9a-f]{7,40}/u.test(line)) {
      kept.push(line);
      inHeader = true;
      seenBlankAfterDate = false;
      subjectCaptured = false;
      continue;
    }
    if (!inHeader) continue;
    if (/^Author:/u.test(line) || /^Date:/u.test(line)) {
      kept.push(line);
      continue;
    }
    if (line.trim().length === 0 && !seenBlankAfterDate) {
      seenBlankAfterDate = true;
      continue;
    }
    if (seenBlankAfterDate && !subjectCaptured && line.trim().length > 0) {
      kept.push(line);
      subjectCaptured = true;
    }
  }

  const reduced = fallbackWhenEmpty(kept, combined);
  return createCompressionResult(reduced, combined, "git-log", ["parse-log"], false);
}

function compressKubectlGet(output: CommandOutput): CompressionResult {
  const combined = combineOutput(output);
  const lines = combined.split("\n");
  if (lines.length <= 300) {
    return createCompressionResult(
      combined.trimEnd(),
      combined,
      "kubectl-get",
      [],
      false,
      estimateTokens(combined),
    );
  }

  const header = lines[0] ?? "";
  const dataLines = lines.slice(1);
  const half = Math.floor((300 - 1) / 2);
  const omitted = dataLines.length - 300 + 1;
  const reduced = [
    header,
    ...dataLines.slice(0, half),
    `[... ${omitted} lines omitted ...]`,
    ...dataLines.slice(-half),
  ].join("\n").trimEnd();
  return createCompressionResult(reduced, combined, "kubectl-get", ["truncate"], true);
}

function compressKubectlDescribe(output: CommandOutput): CompressionResult {
  const combined = combineOutput(output);
  const kept: string[] = [];
  let inEvents = false;
  let inConditions = false;
  let inAnnotations = false;
  let eventLines: string[] = [];

  const processLine = (line: string): void => {
    if (/^Conditions:/u.test(line)) {
      inConditions = true;
      inAnnotations = false;
      kept.push(line);
      return;
    }
    if (/^(Annotations|Tolerations|Volumes|Init Containers|Containers|Node-Selectors|Controlled By|Limits|Requests|Liveness|Readiness|Startup|Environment|Mounts):/u.test(line)) {
      inAnnotations = true;
      inConditions = false;
      return;
    }
    if (/^\S/u.test(line)) {
      inAnnotations = false;
      inConditions = false;
    }
    if (inAnnotations) return;
    if (
      /^(Name|Namespace|Status|Labels|Selector|IP|IPs|Node|Start Time|QoS Class|Priority):\s/u.test(line) ||
      inConditions
    ) {
      kept.push(line);
    }
  };

  for (const line of combined.split("\n")) {
    if (/\b(Warning|Failed|BackOff|CrashLoop|OOMKilled|Error)\b/u.test(line)) {
      kept.push(line);
      continue;
    }
    if (/^Events:/u.test(line)) {
      inEvents = true;
      inAnnotations = false;
      inConditions = false;
      eventLines = [line];
      continue;
    }
    if (inEvents) {
      if (line.trim().length === 0 || /^\S/u.test(line)) {
        kept.push(...eventLines.slice(-20));
        inEvents = false;
        if (line.trim().length > 0) processLine(line);
      } else {
        eventLines.push(line);
      }
      continue;
    }
    processLine(line);
  }
  if (inEvents) kept.push(...eventLines.slice(-20));

  const reduced = fallbackWhenEmpty(kept, combined);
  return createCompressionResult(
    reduced,
    combined,
    "kubectl-describe",
    ["parse-describe"],
    false,
  );
}

function combinePackageManagerOutput(output: CommandOutput): string {
  if (output.stdout.length === 0) return output.stderr;
  if (output.stderr.length === 0) return output.stdout;
  return output.stdout + "\n" + output.stderr;
}

function fallbackWhenEmpty(kept: readonly string[], combined: string): string {
  const reduced = kept.join("\n").trimEnd();
  return reduced.length > 0 ? reduced : combined.trimEnd();
}
