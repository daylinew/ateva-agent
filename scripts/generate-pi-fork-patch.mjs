import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const vendorDir = join(root, "vendor", "pi-coding-agent");
const manifestPath = join(vendorDir, "upstream.json");
const args = parseArgs(process.argv.slice(2));
if (!args.baseline) {
  fail("Usage: node scripts/generate-pi-fork-patch.mjs --baseline <unpacked-package> [--output <patch>]");
}

const baselineDir = resolve(args.baseline);
const baselinePackage = join(baselineDir, "package.json");
try {
  await stat(baselinePackage);
} catch {
  fail("Baseline must be an unpacked package containing package.json: " + baselineDir);
}

const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
const outputPath = resolve(args.output ?? join(vendorDir, manifest.patchFile));
const temp = await mkdtemp(join(tmpdir(), "ateva-pi-patch-"));
try {
  const oldDir = join(temp, "old");
  const newDir = join(temp, "new");
  for (const relativePath of manifest.modifiedFiles) {
    await copyRequired(join(baselineDir, relativePath), join(oldDir, relativePath));
    await copyRequired(join(vendorDir, relativePath), join(newDir, relativePath));
  }
  await normalizeFiles(oldDir, manifest.modifiedFiles);
  await normalizeFiles(newDir, manifest.modifiedFiles);

  const diff = spawnSync(
    "git",
    [
      "diff",
      "--no-index",
      "--binary",
      "--ignore-space-at-eol",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      "--",
      "old",
      "new",
    ],
    { cwd: temp, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  if (diff.status !== 1 || !diff.stdout.trim()) {
    fail(
      "Expected ATEVA differences, but git diff returned " +
        String(diff.status) +
        ": " +
        (diff.stderr || "no patch output"),
    );
  }

  const patch = diff.stdout
    .replaceAll("a/old/", "a/")
    .replaceAll("b/new/", "b/")
    .replaceAll("\\old\\", "\\")
    .replaceAll("\\new\\", "\\")
    .replace(/\r\n/gu, "\n");
  await writeFile(outputPath, patch.endsWith("\n") ? patch : patch + "\n", "utf8");
  process.stdout.write(
    "Generated " +
      outputPath +
      " from " +
      manifest.modifiedFiles.length +
      " maintained ATEVA delta files.\n",
  );
} finally {
  await rm(temp, { recursive: true, force: true });
}

function parseArgs(values) {
  const result = {};
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index];
    if (value === "--baseline") result.baseline = requireValue(values, ++index, value);
    else if (value === "--output") result.output = requireValue(values, ++index, value);
    else fail("Unknown option: " + value);
  }
  return result;
}

function requireValue(values, index, option) {
  const value = values[index];
  if (!value || value.startsWith("--")) fail("Missing value for " + option);
  return value;
}

async function copyRequired(source, destination) {
  try {
    await mkdir(dirname(destination), { recursive: true });
    await cp(source, destination, { force: true });
  } catch (error) {
    fail("Could not copy maintained fork file " + source + ": " + message(error));
  }
}
async function normalizeFiles(directory, files) {
  for (const relativePath of files) {
    if (!/\.(?:js|ts|json|md)$/u.test(relativePath)) continue;
    const path = join(directory, relativePath);
    const content = (await readFile(path, "utf8")).replace(/\r\n/gu, "\n");
    await writeFile(
      path,
      content.endsWith("\n") ? content : content + "\n",
      "utf8",
    );
  }
}


function fail(messageText) {
  process.stderr.write("ATEVA Pi patch: " + messageText + "\n");
  process.exit(1);
}

function message(error) {
  return error instanceof Error ? error.message : String(error);
}
