#!/usr/bin/env node

import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const localCli = resolve(scriptDir, "..", "dist", "cli", "index.js");
const cli = process.env.ATEVA_AGENT_CLI?.trim() || localCli;
const spec = process.env.ATEVA_REVIEW_SPEC?.trim();
const base = process.env.CI_MERGE_REQUEST_DIFF_BASE_SHA?.trim();
const head = process.env.CI_COMMIT_SHA?.trim();
const outputDir = process.env.ATEVA_REVIEW_OUTPUT_DIR?.trim() || ".ateva-review";
const model = process.env.ATEVA_REVIEW_MODEL?.trim();
const apiKey = process.env.ATEVA_AGENT_API_KEY?.trim();

const missing = [
  ...(!spec ? ["ATEVA_REVIEW_SPEC"] : []),
  ...(!base ? ["CI_MERGE_REQUEST_DIFF_BASE_SHA"] : []),
  ...(!head ? ["CI_COMMIT_SHA"] : []),
  ...(!model ? ["ATEVA_REVIEW_MODEL"] : []),
  ...(!apiKey ? ["ATEVA_AGENT_API_KEY"] : []),
];
if (missing.length > 0) {
  process.stderr.write(`ATEVA review preflight failed: missing ${missing.join(", ")}.\n`);
  process.exitCode = 2;
} else if (!existsSync(cli)) {
  process.stderr.write(
    `ATEVA review preflight failed: CLI not found at ${cli}. Set ATEVA_AGENT_CLI.\n`,
  );
  process.exitCode = 2;
} else {
  const execution = spawnSync(
    process.execPath,
    [
      cli,
      "review",
      "run",
      spec,
      "--ci",
      "--base",
      base,
      "--head",
      head,
      "--output-dir",
      outputDir,
      "--model",
      model,
    ],
    {
      cwd: process.cwd(),
      env: process.env,
      stdio: "inherit",
      windowsHide: true,
    },
  );
  if (execution.error) {
    process.stderr.write(`ATEVA review failed to start: ${execution.error.message}\n`);
    process.exitCode = 2;
  } else {
    process.exitCode = execution.status ?? 2;
  }
}
