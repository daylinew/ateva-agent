import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REQUIRED_WINDOWS_TOOLS = ["rg.exe", "fd.exe"] as const;
const DEFAULT_PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

export interface ActivateBundledToolsOptions {
  platform?: NodeJS.Platform;
  arch?: string;
  packageRoot?: string;
  env?: NodeJS.ProcessEnv;
  fileExists?: (path: string) => boolean;
}

/**
 * Make the Windows x64 tools shipped with ATEVA available to Pi's managed
 * grep/find tools and to commands executed through the shell tool.
 */
export function activateBundledWindowsTools(
  options: ActivateBundledToolsOptions = {},
): string | undefined {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  if (platform !== "win32" || arch !== "x64") return undefined;

  const packageRoot = options.packageRoot ?? DEFAULT_PACKAGE_ROOT;
  const toolsDir = join(packageRoot, "vendor", "tools", "win32-x64");
  const fileExists = options.fileExists ?? existsSync;
  if (!REQUIRED_WINDOWS_TOOLS.every((name) => fileExists(join(toolsDir, name)))) {
    return undefined;
  }

  const env = options.env ?? process.env;
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
  const currentPath = env[pathKey] ?? "";
  const entries = currentPath.split(";").filter(Boolean);
  const normalizedToolsDir = normalizeWindowsPath(toolsDir);
  const alreadyConfigured = entries.some(
    (entry) => normalizeWindowsPath(entry) === normalizedToolsDir,
  );
  if (!alreadyConfigured) {
    env[pathKey] = [toolsDir, currentPath].filter(Boolean).join(";");
  }

  return toolsDir;
}

function normalizeWindowsPath(value: string): string {
  return value.replaceAll("/", "\\").replace(/\\+$/u, "").toLowerCase();
}
