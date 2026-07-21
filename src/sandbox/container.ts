import { spawn } from "node:child_process";
import { resolve } from "node:path";

import type { BashOperations } from "@earendil-works/pi-coding-agent";

export type SandboxMode = "host" | "docker" | "podman";

export interface ContainerSandboxOptions {
  mode: Exclude<SandboxMode, "host">;
  image: string;
  workspace: string;
}

/**
 * Run shell commands in a disposable, unprivileged container. The workspace
 * is the only host path mounted read-write. CPU, disk, and domain policies are
 * intentionally outside this adapter.
 */
export function createContainerBashOperations(options: ContainerSandboxOptions): BashOperations {
  const workspace = resolve(options.workspace);
  return {
    exec: async (command, cwd, execution) => {
      const relativeCwd = relativeWorkspacePath(workspace, resolve(cwd));
      const containerCwd = relativeCwd ? `/workspace/${relativeCwd.replaceAll("\\", "/")}` : "/workspace";
      const args = [
        "run",
        "--rm",
        "--interactive",
        "--read-only",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--tmpfs=/tmp:rw,nosuid,nodev",
        "--mount",
        `type=bind,source=${workspace},target=/workspace`,
        "--workdir",
        containerCwd,
        options.image,
        "/bin/sh",
        "-lc",
        command,
      ];
      return await spawnContainer(options.mode, args, execution);
    },
  };
}

export async function probeContainerRuntime(mode: Exclude<SandboxMode, "host">): Promise<boolean> {
  return await new Promise<boolean>((resolveProbe) => {
    const child = spawn(mode, ["version", "--format", "{{.Client.Version}}"], {
      windowsHide: true,
      stdio: "ignore",
    });
    child.once("error", () => resolveProbe(false));
    child.once("exit", (code) => resolveProbe(code === 0));
  });
}

function spawnContainer(
  executable: string,
  args: string[],
  execution: Parameters<BashOperations["exec"]>[2],
): Promise<{ exitCode: number | null }> {
  return new Promise((resolveExecution, reject) => {
    const child = spawn(executable, args, {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (callback: () => void): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      execution.signal?.removeEventListener("abort", abort);
      callback();
    };
    const abort = (): void => {
      child.kill("SIGKILL");
      finish(() => reject(execution.signal?.reason ?? new Error("Sandbox command aborted.")));
    };
    child.stdout.on("data", (chunk: Buffer) => execution.onData(chunk));
    child.stderr.on("data", (chunk: Buffer) => execution.onData(chunk));
    child.once("error", (error) => finish(() => reject(error)));
    child.once("exit", (code) => finish(() => resolveExecution({ exitCode: code })));
    if (execution.timeout !== undefined) {
      timer = setTimeout(() => {
        child.kill("SIGKILL");
        finish(() => reject(new Error(`Sandbox command timed out after ${execution.timeout}s.`)));
      }, execution.timeout * 1_000);
      timer.unref();
    }
    if (execution.signal?.aborted) abort();
    else execution.signal?.addEventListener("abort", abort, { once: true });
  });
}

function relativeWorkspacePath(workspace: string, cwd: string): string {
  const normalizedWorkspace = process.platform === "win32" ? workspace.toLowerCase() : workspace;
  const normalizedCwd = process.platform === "win32" ? cwd.toLowerCase() : cwd;
  if (normalizedCwd === normalizedWorkspace) return "";
  const prefix = normalizedWorkspace.endsWith("\\") || normalizedWorkspace.endsWith("/")
    ? normalizedWorkspace
    : normalizedWorkspace + (process.platform === "win32" ? "\\" : "/");
  if (!normalizedCwd.startsWith(prefix)) {
    throw new Error(`Sandbox working directory is outside the workspace: ${cwd}`);
  }
  return cwd.slice(prefix.length);
}
