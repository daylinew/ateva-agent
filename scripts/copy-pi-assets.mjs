import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const upstream = join(
  root,
  "node_modules",
  "@earendil-works",
  "pi-coding-agent",
  "dist",
);
const runtime = join(root, "pi-runtime");

for (const relativePath of [
  join("modes", "interactive", "theme"),
  join("modes", "interactive", "assets"),
  join("core", "export-html"),
]) {
  await cp(join(upstream, relativePath), join(runtime, "dist", relativePath), {
    recursive: true,
    force: true,
  });
}

const packageJson = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
const runtimePackagePath = join(runtime, "package.json");
const runtimePackage = JSON.parse(await readFile(runtimePackagePath, "utf8"));
runtimePackage.version = packageJson.version;
await mkdir(dirname(runtimePackagePath), { recursive: true });
await writeFile(runtimePackagePath, `${JSON.stringify(runtimePackage, null, 2)}\n`, "utf8");

await cp(join(root, "README.md"), join(runtime, "README.md"), { force: true });
