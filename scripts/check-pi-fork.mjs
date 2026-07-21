import { createHash } from "node:crypto";
import { readFile, readdir, stat } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const vendorDir = join(root, "vendor", "pi-coding-agent");
const companionPackageNames = [
  "@earendil-works/pi-agent-core",
  "@earendil-works/pi-ai",
  "@earendil-works/pi-tui",
];

const [rootPackage, lockfile, forkPackage, manifest, patch] = await Promise.all([
  readJson(join(root, "package.json")),
  readJson(join(root, "package-lock.json")),
  readJson(join(vendorDir, "package.json")),
  readJson(join(vendorDir, "upstream.json")),
  readFile(join(vendorDir, "ateva.patch"), "utf8"),
]);

assert(manifest.schemaVersion === 2, "unsupported Pi fork manifest schema");
assert(
  forkPackage.version === manifest.baselineVersion + "-ateva.1",
  "vendored package version does not match upstream baseline",
);
assert(forkPackage.private === true, "vendored Pi package must remain private");
assert(forkPackage.piConfig?.name === "ateva-agent", "ATEVA package branding is missing");
assert(forkPackage.piConfig?.configDir === ".ateva-agent", "ATEVA config directory is missing");
assert(forkPackage.piConfig?.modelsJsonOnly === true, "strict models.json mode is missing");

const patchHash = createHash("sha256").update(patch).digest("hex");
assert(patchHash === manifest.patchSha256, "ateva.patch hash does not match upstream.json");
const patchFiles = [...patch.matchAll(/^diff --git a\/(.+?) b\/(.+)$/gmu)].map((match) => {
  assert(match[1] === match[2], "patch renames are not allowed: " + match[1] + " -> " + match[2]);
  return match[2];
});
assert(patchFiles.length > 0, "ATEVA patch is empty");
assertEqualSets(patchFiles, manifest.modifiedFiles, "patch paths and modifiedFiles differ");

for (const packageName of companionPackageNames) {
  const recorded = manifest.companionDependencies?.[packageName];
  const required = forkPackage.dependencies?.[packageName];
  assert(recorded === required, "companion dependency snapshot differs for " + packageName);
  const installedRange = rootPackage.dependencies?.[packageName];
  if (!installedRange) continue;
  assert(
    satisfiesMinimum(installedRange, required),
    packageName + " " + installedRange + " does not satisfy " + required,
  );
  const lockEntry = lockfile.packages?.["node_modules/" + packageName];
  assert(lockEntry?.version, "package-lock is missing " + packageName);
  assert(
    satisfiesMinimum(lockEntry.version, required),
    "package-lock has incompatible " + packageName + "@" + lockEntry.version,
  );
}

const runtimeFiles = await walkFiles(vendorDir);
const artifacts = runtimeFiles.filter(
  (file) => file.endsWith(".map") || file.endsWith(".rej") || file.endsWith(".orig"),
);
assert(artifacts.length === 0, "vendored Pi contains generated/conflict artifacts: " + artifacts.join(", "));
for (const relativePath of manifest.modifiedFiles) {
  assert(await exists(join(vendorDir, relativePath)), "maintained Pi file is missing: " + relativePath);
}

const argsJs = await readFile(join(vendorDir, "dist", "cli", "args.js"), "utf8");
assert(!argsJs.includes("--api-key"), "removed --api-key option returned");
const slashCommands = await readFile(join(vendorDir, "dist", "core", "slash-commands.js"), "utf8");
for (const command of ["login", "logout", "share", "changelog"]) {
  assert(
    !new RegExp("name:\\s*[\"']" + command + "[\"']", "u").test(slashCommands),
    "removed /" + command + " command returned",
  );
}
const configJs = await readFile(join(vendorDir, "dist", "config.js"), "utf8");
assert(configJs.includes("MODELS_JSON_ONLY"), "strict model flag export is missing");
const strictModelSurface = (
  await Promise.all(
    ["model-registry.js", "model-resolver.js", "model-runtime.js", "provider-composer.js"].map(
      async (file) => await readFile(join(vendorDir, "dist", "core", file), "utf8"),
    ),
  )
).join("\n");
assert(
  strictModelSurface.includes("MODELS_JSON_ONLY") &&
    (strictModelSurface.includes("getConfiguredModelOverride") ||
      strictModelSurface.includes("applyModelVisibilityPolicy")),
  "strict model allowlist implementation is missing",
);

process.stdout.write(
  "Pi fork verified: upstream " + manifest.baselineVersion +
    ", patch revision " + manifest.patchRevision +
    ", " + manifest.modifiedFiles.length + " maintained runtime files.\n",
);

async function readJson(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

function numericVersion(value) {
  const match = String(value ?? "").match(/(\d+)\.(\d+)\.(\d+)/u);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

function satisfiesMinimum(installedRange, requiredRange) {
  const installed = numericVersion(installedRange);
  const required = numericVersion(requiredRange);
  if (!installed || !required) return installedRange === requiredRange;
  if (installed[0] !== required[0] || installed[1] !== required[1]) return false;
  return installed[2] >= required[2];
}

function assertEqualSets(left, right, problem) {
  const normalizedLeft = [...new Set(left)].sort();
  const normalizedRight = [...new Set(right)].sort();
  assert(JSON.stringify(normalizedLeft) === JSON.stringify(normalizedRight), problem);
}

async function walkFiles(directory) {
  const result = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) result.push(...(await walkFiles(path)));
    else if (entry.isFile()) result.push(path);
  }
  return result;
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

function assert(condition, problem) {
  if (!condition) throw new Error("Pi fork verification failed: " + problem);
}