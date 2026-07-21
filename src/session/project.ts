import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";

export interface AtevaProjectInfo {
  id: string;
  root: string;
  name: string;
}

export function resolveProjectInfo(cwd: string): AtevaProjectInfo {
  const root = findProjectRoot(cwd);
  const identity = normalizeProjectIdentity(root);
  return {
    id: "project_" + createHash("sha256").update(identity).digest("hex").slice(0, 20),
    root,
    name: basename(root) || root,
  };
}

export function findProjectRoot(cwd: string): string {
  let current = canonicalOrResolved(cwd);
  while (true) {
    if (existsSync(resolve(current, ".git"))) return current;
    const parent = dirname(current);
    if (samePath(parent, current)) return canonicalOrResolved(cwd);
    current = parent;
  }
}

export function sameProjectPath(left: string, right: string): boolean {
  return normalizeProjectIdentity(canonicalOrResolved(left)) ===
    normalizeProjectIdentity(canonicalOrResolved(right));
}

function canonicalOrResolved(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function normalizeProjectIdentity(path: string): string {
  const normalized = resolve(path).replaceAll("\\", "/").replace(/\/+$/u, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function samePath(left: string, right: string): boolean {
  return process.platform === "win32"
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}
