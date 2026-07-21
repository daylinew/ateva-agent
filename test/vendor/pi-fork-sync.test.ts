import { readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";

import { describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "..", "..");
const vendor = join(root, "vendor", "pi-coding-agent");

interface UpstreamManifest {
  baselineVersion: string;
  modifiedFiles: string[];
  patchFile: string;
}

describe("Pi thin-fork synchronization boundary", () => {
  it("keeps the replayable patch aligned with the maintained files", async () => {
    const manifest = JSON.parse(
      await readFile(join(vendor, "upstream.json"), "utf8"),
    ) as UpstreamManifest;
    const patch = await readFile(join(vendor, manifest.patchFile), "utf8");
    const patchedFiles = [...patch.matchAll(/^diff --git a\/(.+?) b\/(.+)$/gmu)]
      .map((match) => match[2])
      .sort();

    expect(patchedFiles).toEqual([...manifest.modifiedFiles].sort());
    await expect(
      Promise.all(manifest.modifiedFiles.map((file) => readFile(join(vendor, file)))),
    ).resolves.toHaveLength(manifest.modifiedFiles.length);

    const packageJson = JSON.parse(
      await readFile(join(vendor, "package.json"), "utf8"),
    ) as { private?: boolean; version?: string };
    expect(packageJson.private).toBe(true);
    expect(packageJson.version).toMatch(
      new RegExp(`^${manifest.baselineVersion.replaceAll(".", "\\.")}-ateva\\.`),
    );
  });

  it("does not retain upstream source maps in the runtime-only vendor tree", async () => {
    const maps = (await collectFiles(join(vendor, "dist"))).filter((file) =>
      file.endsWith(".map"),
    );
    expect(maps).toEqual([]);
  });
});

async function collectFiles(directory: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await collectFiles(path)));
    else if (entry.isFile()) files.push(path);
  }
  return files;
}
