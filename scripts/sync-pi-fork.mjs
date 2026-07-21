import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const vendorDir = join(root, "vendor", "pi-coding-agent");
const manifestPath = join(vendorDir, "upstream.json");
const rootPackagePath = join(root, "package.json");
const companionPackageNames = [
  "@earendil-works/pi-agent-core",
  "@earendil-works/pi-ai",
  "@earendil-works/pi-tui",
];
const args = parseArgs(process.argv.slice(2));
const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
const requestedVersion = args.version ?? manifest.baselineVersion;
const workParent = args.apply ? dirname(vendorDir) : tmpdir();
const workRoot = await mkdtemp(join(workParent, "ateva-pi-sync-"));
const stageDir = join(workRoot, "package");
let preserveWork = args.keepTemp;

try {
  const source = await resolveSourcePackage(workRoot, requestedVersion, args.source);
  const upstreamPackage = JSON.parse(
    await readFile(join(source.directory, "package.json"), "utf8"),
  );
  if (args.version && upstreamPackage.version !== args.version) {
    fail(
      "Requested version " +
        args.version +
        " but source package reports " +
        upstreamPackage.version +
        ".",
    );
  }

  const dependencyReview = await reviewCompanionDependencies(upstreamPackage);
  if (dependencyReview.length > 0) {
    process.stdout.write("Companion dependency review:\n");
    for (const item of dependencyReview) {
      process.stdout.write(
        "  - " + item.packageName + " is " + item.installed + " but the target fork requires " + item.required + "\n",
      );
    }
    if (args.apply && !args.allowDependencyDrift && !args.alignCompanions) {
      fail(
        "Refusing --apply while companion Pi packages are out of range. " +
          "Pass --align-companions, update them first, or use --allow-dependency-drift for an intentional staged upgrade.",
      );
    }
  }

  await createVendorShape(source.directory, stageDir, upstreamPackage);
  const modifiedFiles = args.resolved
    ? await importResolvedFork(source.directory, args.resolved, stageDir, upstreamPackage)
    : manifest.modifiedFiles;
  if (!args.resolved) {
    await applyAtevaPatch(stageDir, join(vendorDir, manifest.patchFile));
  }
  await verifyForkSurface(stageDir, modifiedFiles);

  const nextManifest = {
    ...manifest,
    schemaVersion: 2,
    baselineVersion: upstreamPackage.version,
    baselineCommit:
      args.commit ??
      (upstreamPackage.version === manifest.baselineVersion
        ? manifest.baselineCommit
        : null),
    baselineIntegrity:
      source.integrity ??
      (upstreamPackage.version === manifest.baselineVersion
        ? manifest.baselineIntegrity
        : null),
    patchRevision: args.resolved
      ? Number(manifest.patchRevision ?? 0) + 1
      : manifest.patchRevision,
    companionDependencies: selectCompanionDependencies(upstreamPackage),
    modifiedFiles,
  };
  await copyRequired(join(vendorDir, "PATCHES.md"), join(stageDir, "PATCHES.md"));
  await generatePatch(
    source.directory,
    stageDir,
    modifiedFiles,
    join(stageDir, nextManifest.patchFile),
    workRoot,
  );
  nextManifest.patchSha256 = await sha256File(join(stageDir, nextManifest.patchFile));
  await writeFile(
    join(stageDir, "upstream.json"),
    JSON.stringify(nextManifest, null, 2) + "\n",
    "utf8",
  );

  const changes = await compareDirectories(vendorDir, stageDir);
  process.stdout.write(
    "Pi fork dry-run: upstream " +
      upstreamPackage.version +
      ", " +
      changes.length +
      " changed vendored files.\n",
  );
  for (const change of changes.slice(0, 80)) {
    process.stdout.write("  " + change.status.padEnd(8) + " " + change.path + "\n");
  }
  if (changes.length > 80) {
    process.stdout.write("  ... " + (changes.length - 80) + " more files\n");
  }

  if (!args.apply) {
    process.stdout.write(
      "No workspace files were changed. Re-run with --apply after reviewing the dry-run.\n",
    );
  } else {
    const originalRootPackage = await readFile(rootPackagePath, "utf8");
    let alignedPackages = [];
    try {
      if (args.alignCompanions) {
        alignedPackages = await alignCompanionDependencies(upstreamPackage);
      }
      if (changes.length > 0) {
        await replaceVendorAtomically(stageDir, vendorDir);
      }
    } catch (error) {
      if (alignedPackages.length > 0) {
        await writeFile(rootPackagePath, originalRootPackage, "utf8");
      }
      throw error;
    }
    if (changes.length === 0 && alignedPackages.length === 0) {
      process.stdout.write("Vendored Pi fork and companion dependencies are already synchronized.\n");
    } else {
      if (changes.length > 0) process.stdout.write("Updated vendor/pi-coding-agent atomically.\n");
      if (alignedPackages.length > 0) {
        process.stdout.write("Aligned root Pi dependencies: " + alignedPackages.join(", ") + "\n");
      }
      process.stdout.write("Next run: npm install && npm run check\n");
    }
  }
} catch (error) {
  preserveWork = true;
  process.stderr.write("ATEVA Pi sync failed: " + message(error) + "\n");
  process.stderr.write("Staging directory preserved for review: " + workRoot + "\n");
  process.exitCode = 1;
} finally {
  if (!preserveWork) await rm(workRoot, { recursive: true, force: true });
}

async function resolveSourcePackage(workDirectory, version, sourceArgument) {
  if (sourceArgument) {
    let directory = resolve(sourceArgument);
    const monorepoPackage = join(
      directory,
      manifest.packagePath,
    );
    if (await exists(join(monorepoPackage, "package.json"))) {
      directory = monorepoPackage;
    }
    await requireFile(join(directory, "package.json"));
    await requireFile(join(directory, "dist"));
    return { directory, integrity: undefined };
  }

  const downloadDir = join(workDirectory, "download");
  const extractDir = join(workDirectory, "unpacked");
  await mkdir(downloadDir, { recursive: true });
  await mkdir(extractDir, { recursive: true });
  const npmCli = await resolveNpmCli();
  const packed = spawnSync(
    process.execPath,
    [
      npmCli,
      "pack",
      manifest.package + "@" + version,
      "--pack-destination",
      downloadDir,
      "--json",
      "--offline=false",
      "--prefer-online",
    ],
    { cwd: root, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
  );
  if (packed.status !== 0) {
    fail("npm pack failed: " + (packed.stderr || packed.stdout || String(packed.error)));
  }
  const metadata = JSON.parse(packed.stdout);
  const filename = metadata[0]?.filename;
  if (!filename) fail("npm pack did not report a tarball filename.");
  const tarball = join(downloadDir, basename(filename));
  const tar = spawnSync("tar", ["-xf", tarball, "-C", extractDir], {
    encoding: "utf8",
  });
  if (tar.status !== 0) {
    fail("Could not extract upstream package: " + (tar.stderr || String(tar.error)));
  }
  return {
    directory: join(extractDir, "package"),
    integrity: await sha512Integrity(tarball),
  };
}

async function createVendorShape(sourceDir, destination, upstreamPackage) {
  await mkdir(destination, { recursive: true });
  await copyRequired(join(sourceDir, "dist"), join(destination, "dist"), {
    recursive: true,
  });
  for (const file of await walkFiles(join(destination, "dist"))) {
    if (file.endsWith(".map")) await rm(file, { force: true });
  }
  const changelog = join(sourceDir, "CHANGELOG.md");
  if (await exists(changelog)) {
    await copyRequired(changelog, join(destination, "CHANGELOG.md"));
  }
  await writeFile(
    join(destination, "package.json"),
    JSON.stringify(brandPackageManifest(upstreamPackage), null, "\t") + "\n",
    "utf8",
  );
}

async function importResolvedFork(baselineDirectory, resolvedArgument, destination, upstreamPackage) {
  const resolvedDirectory = await resolveResolvedPackage(resolvedArgument);
  const resolvedPackage = JSON.parse(
    await readFile(join(resolvedDirectory, "package.json"), "utf8"),
  );
  const allowedVersions = new Set([
    upstreamPackage.version,
    upstreamPackage.version + "-ateva.1",
  ]);
  if (!allowedVersions.has(resolvedPackage.version)) {
    fail(
      "Resolved fork version " + resolvedPackage.version +
        " does not match upstream " + upstreamPackage.version + ".",
    );
  }

  const artifacts = (await walkFiles(resolvedDirectory)).filter(
    (file) => file.endsWith(".rej") || file.endsWith(".orig"),
  );
  if (artifacts.length > 0) {
    fail(
      "Resolved fork still contains conflict artifacts:\n" +
        artifacts.map((file) => "  - " + file).join("\n"),
    );
  }

  const modifiedFiles = await discoverResolvedModifiedFiles(
    baselineDirectory,
    resolvedDirectory,
  );
  if (modifiedFiles.length === 0) {
    fail("Resolved fork contains no runtime differences from the selected upstream baseline.");
  }
  for (const relativePath of modifiedFiles) {
    await copyRequired(
      join(resolvedDirectory, relativePath),
      join(destination, relativePath),
    );
  }
  await normalizeMaintainedFiles(destination, modifiedFiles);
  process.stdout.write(
    "Imported " + modifiedFiles.length + " resolved ATEVA runtime files from " + resolvedDirectory + ".\n",
  );
  return modifiedFiles;
}

async function resolveResolvedPackage(argument) {
  let directory = resolve(argument);
  const monorepoPackage = join(directory, manifest.packagePath);
  if (await exists(join(monorepoPackage, "package.json"))) {
    directory = monorepoPackage;
  }
  await requireFile(join(directory, "package.json"));
  await requireFile(join(directory, "dist"));
  return directory;
}

async function discoverResolvedModifiedFiles(baselineDirectory, resolvedDirectory) {
  const baselineFiles = await runtimeFileHashes(baselineDirectory);
  const resolvedFiles = await runtimeFileHashes(resolvedDirectory);
  const paths = new Set([...baselineFiles.keys(), ...resolvedFiles.keys()]);
  const modifiedFiles = [];
  for (const relativePath of [...paths].sort()) {
    const baselineHash = baselineFiles.get(relativePath);
    const resolvedHash = resolvedFiles.get(relativePath);
    if (baselineHash === undefined || resolvedHash === undefined) {
      fail(
        "Resolved runtime may only modify existing upstream files; added or removed file: " + relativePath,
      );
    }
    if (baselineHash === resolvedHash) continue;
    if (!/^dist\/.+\.(?:js|d\.ts|json|css|html)$/u.test(relativePath)) {
      fail("Resolved runtime changed an unsupported file type: " + relativePath);
    }
    modifiedFiles.push(relativePath);
  }
  return modifiedFiles;
}

async function runtimeFileHashes(packageDirectory) {
  const distDirectory = join(packageDirectory, "dist");
  const result = new Map();
  for (const file of await walkFiles(distDirectory)) {
    if (file.endsWith(".map") || file.endsWith(".rej") || file.endsWith(".orig")) continue;
    const relativePath = "dist/" + relative(distDirectory, file).replaceAll("\\", "/");
    const content = await readFile(file);
    const normalized = content.includes(0)
      ? content
      : Buffer.from(content.toString("utf8").replace(/\r\n/gu, "\n").trimEnd() + "\n", "utf8");
    result.set(relativePath, createHash("sha256").update(normalized).digest("hex"));
  }
  return result;
}

function brandPackageManifest(upstream) {
  const branded = {};
  let insertedPrivate = false;
  for (const [key, value] of Object.entries(upstream)) {
    if (key === "name") branded.name = "@earendil-works/pi-coding-agent";
    else if (key === "version") branded.version = String(value) + "-ateva.1";
    else if (key === "description") {
      branded.description = "ATEVA-maintained thin fork of Pi coding-agent interactive runtime";
      branded.private = true;
      insertedPrivate = true;
    } else if (key === "private") {
      if (!insertedPrivate) branded.private = true;
    } else if (key === "piConfig") {
      branded.piConfig = {
        name: "ateva-agent",
        configDir: ".ateva-agent",
        modelsJsonOnly: true,
      };
    } else if (key === "bin") {
      branded.bin = { "ateva-pi-engine": "dist/cli.js" };
    } else {
      branded[key] = value;
    }
  }
  if (!insertedPrivate) branded.private = true;
  return branded;
}

async function applyAtevaPatch(destination, patchFile) {
  const checked = spawnSync("git", ["apply", "--check", "--ignore-space-change", patchFile], {
    cwd: destination,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  if (checked.status !== 0) {
    const rejected = spawnSync(
      "git",
      ["apply", "--reject", "--ignore-space-change", patchFile],
      { cwd: destination, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
    );
    fail(
      "ATEVA patch does not apply cleanly. Upstream changed a maintained surface. " +
        "Clean hunks were applied and rejected hunks were written beside their files for manual resolution.\n" +
        (rejected.stderr || rejected.stdout || checked.stderr || checked.stdout || String(checked.error)) +
        "\nResolve every .rej file under " + destination +
        " and rerun with --resolved \"" + destination + "\" for the same target version.",
    );
  }
  const applied = spawnSync("git", ["apply", "--ignore-space-change", patchFile], {
    cwd: destination,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  if (applied.status !== 0) {
    fail("ATEVA patch application failed: " + (applied.stderr || String(applied.error)));
  }
}

async function normalizeMaintainedFiles(directory, files) {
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

async function verifyForkSurface(directory, modifiedFiles) {
  const packageJson = JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
  assert(packageJson.private === true, "vendored Pi package must remain private");
  assert(packageJson.piConfig?.name === "ateva-agent", "ATEVA package name is missing");
  assert(packageJson.piConfig?.configDir === ".ateva-agent", "ATEVA config directory is missing");
  assert(packageJson.piConfig?.modelsJsonOnly === true, "strict models.json mode is missing");

  const argsJs = await readFile(join(directory, "dist", "cli", "args.js"), "utf8");
  assert(!argsJs.includes("--api-key"), "removed --api-key option returned");

  const slashCommands = await readFile(
    join(directory, "dist", "core", "slash-commands.js"),
    "utf8",
  );
  for (const command of ["login", "logout", "share", "changelog"]) {
    assert(
      !new RegExp("name:\\s*[\"']" + command + "[\"']", "u").test(slashCommands),
      "removed /" + command + " command returned",
    );
  }

  const configJs = await readFile(join(directory, "dist", "config.js"), "utf8");
  assert(configJs.includes("MODELS_JSON_ONLY"), "strict model flag export is missing");
  const strictModelSources = await Promise.all(
    ["model-registry.js", "model-resolver.js", "model-runtime.js", "provider-composer.js"].map(
      async (file) => await readFile(join(directory, "dist", "core", file), "utf8"),
    ),
  );
  const strictModelSurface = strictModelSources.join("\n");
  assert(
    strictModelSurface.includes("MODELS_JSON_ONLY") &&
      (strictModelSurface.includes("getConfiguredModelOverride") ||
        strictModelSurface.includes("applyModelVisibilityPolicy")),
    "strict model allowlist implementation is missing",
  );

  for (const relativePath of modifiedFiles) {
    await requireFile(join(directory, relativePath));
    if (!relativePath.endsWith(".js")) continue;
    const checked = spawnSync(process.execPath, ["--check", join(directory, relativePath)], {
      encoding: "utf8",
    });
    if (checked.status !== 0) {
      fail("JavaScript syntax check failed for " + relativePath + ": " + checked.stderr);
    }
  }

  const maps = (await walkFiles(join(directory, "dist"))).filter((file) => file.endsWith(".map"));
  assert(maps.length === 0, "source maps must not be included in the thin runtime fork");
}

function selectCompanionDependencies(upstreamPackage) {
  return Object.fromEntries(
    companionPackageNames.flatMap((packageName) => {
      const required = upstreamPackage.dependencies?.[packageName];
      return required ? [[packageName, required]] : [];
    }),
  );
}

async function reviewCompanionDependencies(upstreamPackage) {
  const rootPackage = JSON.parse(await readFile(rootPackagePath, "utf8"));
  const review = [];
  for (const packageName of companionPackageNames) {
    const required = upstreamPackage.dependencies?.[packageName];
    const installed = rootPackage.dependencies?.[packageName];
    if (!required || !installed || satisfiesMinimum(installed, required)) continue;
    review.push({ packageName, installed, required });
  }
  return review;
}

async function alignCompanionDependencies(upstreamPackage) {
  const rootPackage = JSON.parse(await readFile(rootPackagePath, "utf8"));
  const changed = [];
  for (const packageName of companionPackageNames) {
    const required = upstreamPackage.dependencies?.[packageName];
    if (!required || !rootPackage.dependencies?.[packageName]) continue;
    const target = numericVersionString(required);
    if (!target) fail("Cannot align unsupported Pi dependency range: " + packageName + " " + required);
    if (rootPackage.dependencies[packageName] === target) continue;
    rootPackage.dependencies[packageName] = target;
    changed.push(packageName + "@" + target);
  }
  if (changed.length > 0) {
    await writeFile(rootPackagePath, JSON.stringify(rootPackage, null, 2) + "\n", "utf8");
  }
  return changed;
}

function satisfiesMinimum(installedRange, requiredRange) {
  const installed = numericVersion(installedRange);
  const required = numericVersion(requiredRange);
  if (!installed || !required) return installedRange === requiredRange;
  if (installed[0] !== required[0] || installed[1] !== required[1]) return false;
  return installed[2] >= required[2];
}

function numericVersion(value) {
  const match = String(value).match(/(\d+)\.(\d+)\.(\d+)/u);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

function numericVersionString(value) {
  const version = numericVersion(value);
  return version ? version.join(".") : undefined;
}

async function generatePatch(baseline, fork, files, output, workDirectory) {
  const patchRoot = join(workDirectory, "patch");
  const oldDir = join(patchRoot, "old");
  const newDir = join(patchRoot, "new");
  await rm(patchRoot, { recursive: true, force: true });
  for (const relativePath of files) {
    await copyRequired(join(baseline, relativePath), join(oldDir, relativePath));
    await copyRequired(join(fork, relativePath), join(newDir, relativePath));
  }
  await normalizeMaintainedFiles(oldDir, files);
  await normalizeMaintainedFiles(newDir, files);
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
    { cwd: patchRoot, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  if (diff.status !== 1 || !diff.stdout.trim()) {
    fail("Could not regenerate the ATEVA patch: " + (diff.stderr || String(diff.error)));
  }
  const patch = diff.stdout
    .replaceAll("a/old/", "a/")
    .replaceAll("b/new/", "b/")
    .replace(/\r\n/gu, "\n");
  await writeFile(output, patch.endsWith("\n") ? patch : patch + "\n", "utf8");
}

async function compareDirectories(left, right) {
  const leftFiles = await relativeFiles(left);
  const rightFiles = await relativeFiles(right);
  const paths = new Set([...leftFiles.keys(), ...rightFiles.keys()]);
  const changes = [];
  for (const path of [...paths].sort()) {
    const leftHash = leftFiles.get(path);
    const rightHash = rightFiles.get(path);
    if (leftHash === undefined) changes.push({ status: "ADDED", path });
    else if (rightHash === undefined) changes.push({ status: "REMOVED", path });
    else if (leftHash !== rightHash) changes.push({ status: "MODIFIED", path });
  }
  return changes;
}

async function relativeFiles(directory) {
  const result = new Map();
  for (const file of await walkFiles(directory)) {
    const path = relative(directory, file).replaceAll("\\", "/");
    const content = await readFile(file);
    const normalized = content.includes(0)
      ? content
      : Buffer.from(content.toString("utf8").replace(/\r\n/gu, "\n").trimEnd() + "\n", "utf8");
    result.set(path, createHash("sha256").update(normalized).digest("hex"));
  }
  return result;
}

async function replaceVendorAtomically(stage, destination) {
  const backup = destination + ".backup-" + process.pid;
  await rename(destination, backup);
  try {
    await rename(stage, destination);
    await rm(backup, { recursive: true, force: true });
  } catch (error) {
    if (await exists(destination)) await rm(destination, { recursive: true, force: true });
    await rename(backup, destination);
    throw error;
  }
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

async function copyRequired(source, destination, options = {}) {
  await requireFile(source);
  await mkdir(dirname(destination), { recursive: true });
  await cp(source, destination, { force: true, ...options });
}

async function requireFile(path) {
  try {
    await stat(path);
  } catch {
    fail("Required upstream file is missing: " + path);
  }
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}
async function resolveNpmCli() {
  const candidates = [
    process.env.npm_execpath,
    join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js"),
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (await exists(candidate)) return candidate;
  }
  fail(
    "Could not locate npm-cli.js. Run through `npm run pi:sync` or install npm beside Node.js.",
  );
}


async function sha512Integrity(path) {
  const content = await readFile(path);
  return "sha512-" + createHash("sha512").update(content).digest("base64");
}

async function sha256File(path) {
  const content = await readFile(path);
  return createHash("sha256").update(content).digest("hex");
}

function parseArgs(values) {
  const result = {
    apply: false,
    keepTemp: false,
    allowDependencyDrift: false,
  };
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index];
    if (value === "--version") result.version = requireValue(values, ++index, value);
    else if (value === "--source") result.source = requireValue(values, ++index, value);
    else if (value === "--commit") result.commit = requireValue(values, ++index, value);
    else if (value === "--apply") result.apply = true;
    else if (value === "--keep-temp") result.keepTemp = true;
    else if (value === "--allow-dependency-drift") result.allowDependencyDrift = true;
    else if (value === "--align-companions") result.alignCompanions = true;
    else if (value === "--resolved") result.resolved = requireValue(values, ++index, value);
    else fail("Unknown option: " + value);
  }
  if (result.source && result.version) fail("Use either --source or --version, not both.");
  if (result.resolved && !result.source && !result.version) {
    fail("--resolved requires an explicit --version or --source baseline.");
  }
  if (result.alignCompanions && result.allowDependencyDrift) {
    fail("Use either --align-companions or --allow-dependency-drift, not both.");
  }
  if (result.version && !/^[0-9A-Za-z][0-9A-Za-z.+_-]*$/u.test(result.version)) {
    fail("Version contains unsupported characters: " + result.version);
  }
  return result;
}

function requireValue(values, index, option) {
  const value = values[index];
  if (!value || value.startsWith("--")) fail("Missing value for " + option);
  return value;
}

function assert(condition, problem) {
  if (!condition) fail(problem);
}

function fail(problem) {
  throw new Error(problem);
}

function message(error) {
  return error instanceof Error ? error.message : String(error);
}
