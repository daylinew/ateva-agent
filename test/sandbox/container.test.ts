import { EventEmitter } from "node:events";
import { resolve } from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";

const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));

vi.mock("node:child_process", () => ({ spawn: spawnMock }));

import { createContainerBashOperations } from "../../src/sandbox/container.js";

class FakeChild extends EventEmitter {
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  readonly kill = vi.fn();
}

describe("container shell sandbox", () => {
  beforeEach(() => spawnMock.mockReset());

  it("runs the command with the hardened disposable-container flags", async () => {
    const child = new FakeChild();
    spawnMock.mockReturnValue(child);
    const workspace = resolve("sandbox-workspace");
    const operations = createContainerBashOperations({
      mode: "docker",
      image: "node:22-bookworm-slim",
      workspace,
    });
    const output: string[] = [];

    const running = operations.exec("npm test", workspace, {
      onData: (chunk) => output.push(chunk.toString("utf8")),
    });

    expect(spawnMock).toHaveBeenCalledWith(
      "docker",
      expect.arrayContaining([
        "run",
        "--rm",
        "--read-only",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--tmpfs=/tmp:rw,nosuid,nodev",
        `type=bind,source=${workspace},target=/workspace`,
        "--workdir",
        "/workspace",
        "node:22-bookworm-slim",
        "/bin/sh",
        "-lc",
        "npm test",
      ]),
      expect.objectContaining({ windowsHide: true }),
    );

    child.stdout.emit("data", Buffer.from("ok"));
    child.emit("exit", 0);
    await expect(running).resolves.toEqual({ exitCode: 0 });
    expect(output).toEqual(["ok"]);
  });

  it("rejects a working directory outside the mounted workspace before spawning", async () => {
    const operations = createContainerBashOperations({
      mode: "podman",
      image: "node:22-bookworm-slim",
      workspace: resolve("sandbox-workspace"),
    });

    await expect(operations.exec("pwd", resolve("outside-workspace"), {
      onData: () => undefined,
    })).rejects.toThrow("outside the workspace");
    expect(spawnMock).not.toHaveBeenCalled();
  });
});
