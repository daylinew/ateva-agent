import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { BRAND } from "../brand.js";

export interface UpdateManifest {
  schemaVersion?: number;
  product?: string;
  version: string;
  channel?: string;
  platform?: string;
  archive?: {
    file?: string;
    url?: string;
    sha256?: string;
    size?: number;
  };
}

export interface UpdateCheckResult {
  currentVersion: string;
  latestVersion: string;
  updateAvailable: boolean;
  manifestUrl: string;
  packageSpec: string;
  archiveUrl: string;
  sha256: string;
  size?: number;
}

export interface UpdateServiceOptions {
  manifestUrl?: string;
  /** @deprecated Use manifestUrl. Kept for callers of the original updater API. */
  registryUrl?: string;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof globalThis.fetch;
  privateToken?: string;
  installRoot?: string;
  powershell?: string;
  runInstaller?: (update: UpdateCheckResult) => Promise<void>;
}

interface PortableInstallerOptions {
  fetch: typeof globalThis.fetch;
  headers: Readonly<Record<string, string>>;
  installRoot?: string;
  powershell: string;
}

/** Explicit, auditable ZIP updater. Checks are read-only; install requires a caller action. */
export class AtevaUpdateService {
  readonly #manifestUrl: string;
  readonly #fetch: typeof globalThis.fetch;
  readonly #headers: Readonly<Record<string, string>>;
  readonly #runInstaller: (update: UpdateCheckResult) => Promise<void>;

  constructor(options: UpdateServiceOptions = {}) {
    const env = options.env ?? process.env;
    this.#manifestUrl = (
      options.manifestUrl ??
      options.registryUrl ??
      env.ATEVA_UPDATE_MANIFEST_URL ??
      readBundledUpdateSource()
    )?.trim() ?? "";
    this.#fetch = options.fetch ?? globalThis.fetch;
    const privateToken = options.privateToken ?? env.ATEVA_UPDATE_TOKEN;
    this.#headers = Object.freeze({
      accept: "application/json",
      "user-agent": `${BRAND.cliName}/${BRAND.version}`,
      ...(privateToken ? { "PRIVATE-TOKEN": privateToken } : {}),
    });
    const installRoot = options.installRoot ?? inferCurrentInstallRoot();
    const powershell = options.powershell ?? "powershell.exe";
    this.#runInstaller = options.runInstaller ?? (
      (update) => installPortableUpdate(update, {
        fetch: this.#fetch,
        headers: this.#headers,
        ...(installRoot ? { installRoot } : {}),
        powershell,
      })
    );
  }

  async check(): Promise<UpdateCheckResult> {
    if (!this.#manifestUrl) {
      throw new Error(
        "No internal update source is configured. Set ATEVA_UPDATE_MANIFEST_URL or install a release that contains update-source.json.",
      );
    }
    const manifestUrl = parseHttpUrl(this.#manifestUrl, "update manifest").toString();
    const response = await this.#fetch(manifestUrl, {
      headers: this.#headers,
      redirect: "follow",
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`Update manifest returned HTTP ${response.status}.`);
    const manifest = await response.json() as UpdateManifest;
    if (!isVersion(manifest.version)) throw new Error("Update manifest returned an invalid version.");
    if (manifest.product !== undefined && manifest.product !== BRAND.cliName) {
      throw new Error(`Update manifest is for an unexpected product: ${manifest.product}.`);
    }
    if (manifest.platform !== undefined && manifest.platform !== "win-x64") {
      throw new Error(`Update manifest is for an unsupported platform: ${manifest.platform}.`);
    }

    const archive = manifest.archive;
    const archiveLocation = archive?.url?.trim() || archive?.file?.trim();
    if (!archiveLocation) throw new Error("Update manifest does not declare an archive URL.");
    const archiveUrl = parseHttpUrl(
      new URL(archiveLocation, manifestUrl).toString(),
      "update archive",
    );
    const sourceUrl = new URL(manifestUrl);
    if (archiveUrl.origin !== sourceUrl.origin) {
      throw new Error("Update archive must use the same origin as the update manifest.");
    }
    const sha256 = archive?.sha256?.trim().toLowerCase() ?? "";
    if (!/^[0-9a-f]{64}$/u.test(sha256)) {
      throw new Error("Update manifest does not contain a valid SHA-256 digest.");
    }
    if (
      archive?.size !== undefined &&
      (!Number.isSafeInteger(archive.size) || archive.size <= 0)
    ) {
      throw new Error("Update manifest contains an invalid archive size.");
    }

    return {
      currentVersion: BRAND.version,
      latestVersion: manifest.version.replace(/^v/u, ""),
      updateAvailable: compareVersions(manifest.version, BRAND.version) > 0,
      manifestUrl,
      packageSpec: archiveUrl.toString(),
      archiveUrl: archiveUrl.toString(),
      sha256,
      ...(archive?.size !== undefined ? { size: archive.size } : {}),
    };
  }

  async install(check?: UpdateCheckResult): Promise<UpdateCheckResult> {
    const result = check ?? await this.check();
    if (result.updateAvailable) await this.#runInstaller(result);
    return result;
  }
}

export function compareVersions(left: string, right: string): number {
  const a = parseVersion(left);
  const b = parseVersion(right);
  for (let index = 0; index < 3; index += 1) {
    const difference = (a.numbers[index] ?? 0) - (b.numbers[index] ?? 0);
    if (difference !== 0) return Math.sign(difference);
  }
  if (a.prerelease === b.prerelease) return 0;
  if (!a.prerelease) return 1;
  if (!b.prerelease) return -1;
  return a.prerelease.localeCompare(b.prerelease, "en", { numeric: true });
}

async function installPortableUpdate(
  update: UpdateCheckResult,
  options: PortableInstallerOptions,
): Promise<void> {
  if (process.platform !== "win32") {
    throw new Error("The self-contained ZIP updater currently supports Windows only.");
  }
  const temporaryRoot = await mkdtemp(join(tmpdir(), "ateva-agent-update-"));
  const archivePath = join(temporaryRoot, "ateva-agent.zip");
  const expandedRoot = join(temporaryRoot, "expanded");
  const extractScript = join(temporaryRoot, "expand-update.ps1");
  try {
    const response = await options.fetch(update.archiveUrl, {
      headers: {
        ...options.headers,
        accept: "application/zip, application/octet-stream",
      },
      redirect: "follow",
      signal: AbortSignal.timeout(5 * 60_000),
    });
    if (!response.ok) throw new Error(`Update archive returned HTTP ${response.status}.`);
    const archive = Buffer.from(await response.arrayBuffer());
    if (update.size !== undefined && archive.byteLength !== update.size) {
      throw new Error(
        `Update archive size mismatch: expected ${update.size}, received ${archive.byteLength}.`,
      );
    }
    const digest = createHash("sha256").update(archive).digest("hex");
    if (digest !== update.sha256) {
      throw new Error("Update archive SHA-256 verification failed.");
    }
    await writeFile(archivePath, archive, { mode: 0o600 });
    await writeFile(
      extractScript,
      [
        "param([Parameter(Mandatory)][string]$Archive, [Parameter(Mandatory)][string]$Destination)",
        "$ErrorActionPreference = 'Stop'",
        "Expand-Archive -LiteralPath $Archive -DestinationPath $Destination -Force",
        "",
      ].join("\r\n"),
      { encoding: "utf8", mode: 0o600 },
    );
    await runProcess(options.powershell, [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      extractScript,
      "-Archive",
      archivePath,
      "-Destination",
      expandedRoot,
    ]);

    const entries = await readdir(expandedRoot, { withFileTypes: true });
    const releaseDirectories = entries.filter((entry) => entry.isDirectory());
    if (releaseDirectories.length !== 1 || entries.length !== 1) {
      throw new Error("Update archive must contain exactly one release directory.");
    }
    const releaseName = releaseDirectories[0]?.name;
    if (!releaseName) throw new Error("Update archive has no release directory.");
    const releaseRoot = join(expandedRoot, releaseName);
    const releaseInfoPath = join(releaseRoot, "release-info.json");
    if (!existsSync(releaseInfoPath)) throw new Error("Update archive does not contain release-info.json.");
    const releaseInfo = JSON.parse(await readFile(releaseInfoPath, "utf8")) as {
      product?: unknown;
      version?: unknown;
      platform?: unknown;
    };
    if (
      releaseInfo.product !== BRAND.cliName ||
      releaseInfo.version !== update.latestVersion ||
      releaseInfo.platform !== "win-x64"
    ) {
      throw new Error("Update archive identity does not match the update manifest.");
    }
    const installer = join(releaseRoot, "install-user.ps1");
    if (!existsSync(installer)) throw new Error("Update archive does not contain install-user.ps1.");

    await runProcess(options.powershell, [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      installer,
      ...(options.installRoot ? ["-InstallRoot", options.installRoot] : []),
      "-NoPathUpdate",
    ]);
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true });
  }
}

async function runProcess(command: string, args: readonly string[]): Promise<void> {
  await new Promise<void>((resolvePromise, reject) => {
    const child = spawn(command, [...args], {
      stdio: "inherit",
      windowsHide: true,
    });
    child.once("error", reject);
    child.once("exit", (code) => code === 0
      ? resolvePromise()
      : reject(new Error(`${basename(command)} exited with code ${code ?? "unknown"}.`)));
  });
}

function readBundledUpdateSource(): string | undefined {
  try {
    const serviceDirectory = dirname(fileURLToPath(import.meta.url));
    const versionRoot = resolve(serviceDirectory, "..", "..", "..");
    const sourceFile = join(versionRoot, "update-source.json");
    const source = JSON.parse(readFileSync(sourceFile, "utf8")) as { manifestUrl?: unknown };
    return typeof source.manifestUrl === "string" ? source.manifestUrl : undefined;
  } catch {
    return undefined;
  }
}

function inferCurrentInstallRoot(): string | undefined {
  const serviceDirectory = dirname(fileURLToPath(import.meta.url));
  const versionRoot = resolve(serviceDirectory, "..", "..", "..");
  const versionsRoot = dirname(versionRoot);
  if (basename(versionsRoot).toLowerCase() !== "versions") return undefined;
  const installRoot = dirname(versionsRoot);
  return existsSync(join(installRoot, "current.txt")) ? installRoot : undefined;
}

function parseHttpUrl(value: string, description: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`The ${description} URL is invalid.`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`The ${description} URL must use HTTP or HTTPS.`);
  }
  return parsed;
}

function isVersion(value: unknown): value is string {
  return typeof value === "string" && /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(value);
}

function parseVersion(value: string): { numbers: number[]; prerelease: string } {
  if (!isVersion(value)) throw new Error(`Invalid semantic version: ${value}`);
  const normalized = value.replace(/^v/u, "");
  const [core = "0.0.0", prerelease = ""] = normalized.split("-", 2);
  return { numbers: core.split(".").map(Number), prerelease };
}
