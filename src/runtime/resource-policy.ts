import { realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export interface AtevaContextFile {
  readonly path: string;
  readonly content: string;
}

export interface AtevaResourcePolicyOptions {
  readonly cwd: string;
  readonly contextRoot: string;
  readonly runtimeDir: string;
  readonly mode?: "default" | "isolated";
}

/**
 * Keep Pi's executable extension surfaces disabled while restoring declarative
 * repository context. AGENTS.md and SKILL.md files may influence model behavior,
 * but cannot register code, tools, prompt templates, or themes.
 */
export function createAtevaResourcePolicy(options: AtevaResourcePolicyOptions) {
  const contextRoot = canonicalOrResolved(options.contextRoot);
  const runtimeDir = canonicalOrResolved(options.runtimeDir);
  const isolated = options.mode === "isolated";

  return {
    noExtensions: true,
    noSkills: isolated,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: isolated,
    additionalSkillPaths: isolated ? [] : collectProjectSkillPaths(options.cwd, contextRoot),
    agentsFilesOverride: (base: { agentsFiles: AtevaContextFile[] }) => ({
      agentsFiles: isolated
        ? []
        : base.agentsFiles.filter((file) =>
            isAllowedAgentsFile(file.path, contextRoot, runtimeDir),
          ),
    }),
  } as const;
}

/**
 * Discover ATEVA-native and Agent Skills-standard directories from the active
 * working directory up to the workspace context root. Closer directories win
 * name collisions because they are returned first.
 */
export function collectProjectSkillPaths(cwd: string, contextRoot: string): string[] {
  const root = resolve(contextRoot);
  let current = resolve(cwd);
  if (!isWithinDirectory(root, current)) current = root;

  const paths: string[] = [];
  while (true) {
    const candidates = [
      join(current, ".ateva-agent", "skills"),
      join(current, ".agents", "skills"),
    ];
    paths.push(...candidates.filter(isDirectory));
    if (samePath(current, root)) break;
    const parent = dirname(current);
    if (samePath(parent, current) || !isWithinDirectory(root, parent)) break;
    current = parent;
  }
  return paths;
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function isAllowedAgentsFile(path: string, contextRoot: string, runtimeDir: string): boolean {
  if (basename(path).toLowerCase() !== "agents.md") return false;
  const canonical = canonicalOrResolved(path);
  return isWithinDirectory(contextRoot, canonical) || isWithinDirectory(runtimeDir, canonical);
}

function canonicalOrResolved(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function isWithinDirectory(root: string, candidate: string): boolean {
  const pathFromRoot = relative(root, candidate);
  return (
    pathFromRoot === "" ||
    (pathFromRoot !== ".." && !pathFromRoot.startsWith(`..${sep}`) && !isAbsolute(pathFromRoot))
  );
}

function samePath(left: string, right: string): boolean {
  return process.platform === "win32"
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}
