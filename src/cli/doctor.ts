import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import { promisify } from "node:util";

import type { AgentRegistry } from "../agents/registry.js";
import type { ConfigStore } from "../config/store.js";

const execFileAsync = promisify(execFile);

export type DoctorStatus = "ok" | "warning" | "error";

export interface DoctorCheck {
  name: string;
  status: DoctorStatus;
  message: string;
}

export interface DoctorReport {
  checks: DoctorCheck[];
}

export async function createDoctorReport(
  store: ConfigStore,
  registry: AgentRegistry,
): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];
  let configuredSandbox: "host" | "docker" | "podman" = "host";
  const nodeVersion = process.versions.node;
  checks.push({
    name: "Node.js",
    status: meetsMinimumNode(nodeVersion) ? "ok" : "error",
    message: `${nodeVersion} (requires 22.19.0 or newer)`,
  });

  try {
    const config = await store.load();
    checks.push({ name: "Configuration", status: "ok", message: store.paths.configFile });
    configuredSandbox = config.sandboxMode;
    checks.push({
      name: "Long-task harness",
      status: "ok",
      message: `${config.harnessMaxDurationMs}ms max · ${config.harnessWatchdogTimeoutMs}ms watchdog · ${config.harnessHeartbeatIntervalMs}ms heartbeat`,
    });
    checks.push({
      name: "Model",
      status: config.model || config.provider ? "ok" : "warning",
      message: config.model
        ? config.model.includes("/")
          ? config.model
          : `${config.provider ? `${config.provider}/` : ""}${config.model}`
        : "No default model configured",
    });
  } catch (error) {
    checks.push({
      name: "Configuration",
      status: "error",
      message: error instanceof Error ? error.message : String(error),
    });
  }

  try {
    await access(store.paths.home);
    checks.push({ name: "ATEVA Agent home", status: "ok", message: store.paths.home });
  } catch {
    checks.push({
      name: "ATEVA Agent home",
      status: "warning",
      message: `Not initialized; run 'ateva-agent config init'`,
    });
  }

  if (configuredSandbox !== "host") {
    const sandbox = await commandCheck("Container sandbox", configuredSandbox, ["version", "--format", "{{.Client.Version}}"]);
    checks.push({
      ...sandbox,
      status: sandbox.status === "ok" ? "ok" : "error",
      message: sandbox.status === "ok" ? `${configuredSandbox}: ${sandbox.message}` : `${configuredSandbox} is configured but unavailable`,
    });
  } else {
    checks.push({ name: "Container sandbox", status: "warning", message: "disabled (host execution)" });
  }
  checks.push(await commandCheck("Git", "git", ["--version"]));
  checks.push(await commandCheck("Bash", "bash", ["--version"]));
  checks.push({
    name: "Agent profiles",
    status: registry.list().length > 0 ? "ok" : "error",
    message: `${registry.list().length} available`,
  });
  return { checks };
}

export function doctorExitCode(report: DoctorReport): number {
  return report.checks.some((check) => check.status === "error") ? 1 : 0;
}

async function commandCheck(name: string, command: string, args: string[]): Promise<DoctorCheck> {
  try {
    const { stdout, stderr } = await execFileAsync(command, args, {
      windowsHide: true,
      timeout: 5_000,
    });
    const firstLine = `${stdout}${stderr}`.trim().split(/\r?\n/u)[0] || "available";
    return { name, status: "ok", message: firstLine };
  } catch {
    return {
      name,
      status: name === "Bash" && process.platform !== "win32" ? "error" : "warning",
      message: `${command} was not found on PATH`,
    };
  }
}

function meetsMinimumNode(version: string): boolean {
  const [major = 0, minor = 0, patch = 0] = version.split(".").map(Number);
  if (major !== 22) return major > 22;
  if (minor !== 19) return minor > 19;
  return patch >= 0;
}
