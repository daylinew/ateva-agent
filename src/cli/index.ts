#!/usr/bin/env node

import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
process.env.PI_PACKAGE_DIR =
  process.env.ATEVA_PI_PACKAGE_DIR ?? join(packageRoot, "pi-runtime");
process.env.PI_SKIP_VERSION_CHECK = "1";

const { runCli } = await import("./app.js");

const exitCode = await runCli(process.argv.slice(2));
process.exitCode = exitCode;
