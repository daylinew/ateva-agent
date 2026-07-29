import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { type AtevaPaths, resolveAtevaPaths } from "./paths.js";
import { DEFAULT_CONFIG, type AtevaConfig, parseConfig } from "./types.js";

export class ConfigStore {
  readonly paths: AtevaPaths;

  constructor(paths = resolveAtevaPaths()) {
    this.paths = paths;
  }

  async ensureDirectories(): Promise<void> {
    await Promise.all([
      this.paths.home,
      this.paths.runtimeDir,
      this.paths.sessionsDir,
      this.paths.globalWorkspaceDir,
      this.paths.agentsDir,
      this.paths.workflowsDir,
      this.paths.reviewRulesDir,
      this.paths.artifactsDir,
      this.paths.logsDir,
    ].map((directory) => mkdir(directory, { recursive: true })));
  }

  async load(): Promise<AtevaConfig> {
    try {
      const content = await readFile(this.paths.configFile, "utf8");
      return parseConfig(JSON.parse(content) as unknown);
    } catch (error) {
      if (isNotFound(error)) return { ...DEFAULT_CONFIG };
      throw error;
    }
  }

  async save(config: AtevaConfig): Promise<void> {
    const validated = parseConfig(config);
    await mkdir(dirname(this.paths.configFile), { recursive: true });
    await writeFile(this.paths.configFile, `${JSON.stringify(validated, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
  }

  async initialize(): Promise<AtevaConfig> {
    await this.ensureDirectories();
    const config = await this.load();
    await this.save(config);
    return config;
  }
}

function isNotFound(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}
