import { join } from "node:path";

import { ConfigStore } from "../config/store.js";
import { AgentRegistry } from "./registry.js";

export interface LoadAgentRegistryOptions {
  cwd: string;
  configStore?: ConfigStore;
}

export async function loadAgentRegistry(options: LoadAgentRegistryOptions): Promise<AgentRegistry> {
  const configStore = options.configStore ?? new ConfigStore();
  const config = await configStore.load();
  const registry = new AgentRegistry();
  await registry.loadDirectory(configStore.paths.agentsDir);
  if (config.allowProjectAgents) {
    await registry.loadDirectory(join(options.cwd, ".ateva-agent", "agents"));
  }
  return registry;
}

