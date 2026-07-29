import { homedir } from "node:os";
import { join, resolve } from "node:path";

import { BRAND } from "../brand.js";

export interface AtevaPaths {
  home: string;
  configFile: string;
  credentialsFile: string;
  modelsFile: string;
  mcpFile: string;
  policyFile: string;
  workflowRunsFile: string;
  executionRunsFile: string;
  lspFile: string;
  sessionCatalogFile: string;
  runtimeDir: string;
  sessionsDir: string;
  globalWorkspaceDir: string;
  agentsDir: string;
  workflowsDir: string;
  reviewRulesDir: string;
  artifactsDir: string;
  logsDir: string;
}

export interface ResolveHomeOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  userHome?: string;
}

export function resolveAtevaHome(options: ResolveHomeOptions = {}): string {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const userHome = options.userHome ?? homedir();
  const explicit = env[BRAND.configEnv]?.trim();

  if (explicit) return resolve(explicit);
  if (platform === "win32") {
    return resolve(env.LOCALAPPDATA?.trim() || join(userHome, "AppData", "Local"), BRAND.productName);
  }

  const xdg = env.XDG_CONFIG_HOME?.trim();
  return resolve(xdg || join(userHome, ".config"), BRAND.cliName);
}

export function resolveAtevaPaths(home = resolveAtevaHome()): AtevaPaths {
  const normalizedHome = resolve(home);
  return {
    home: normalizedHome,
    configFile: join(normalizedHome, "config.json"),
    credentialsFile: join(normalizedHome, "credentials.json"),
    workflowRunsFile: join(normalizedHome, "workflow-runs.sqlite"),
    executionRunsFile: join(normalizedHome, "execution-runs.sqlite"),
    modelsFile: join(normalizedHome, "models.json"),
    lspFile: join(normalizedHome, "lsp.json"),
    mcpFile: join(normalizedHome, "mcp.json"),
    policyFile: join(normalizedHome, "policy.json"),
    sessionCatalogFile: join(normalizedHome, "sessions.sqlite"),
    runtimeDir: join(normalizedHome, "runtime"),
    sessionsDir: join(normalizedHome, "sessions"),
    globalWorkspaceDir: join(normalizedHome, "workspace"),
    agentsDir: join(normalizedHome, "agents"),
    workflowsDir: join(normalizedHome, "workflows"),
    reviewRulesDir: join(normalizedHome, "review-rules"),
    artifactsDir: join(normalizedHome, "artifacts"),
    logsDir: join(normalizedHome, "logs"),
  };
}
