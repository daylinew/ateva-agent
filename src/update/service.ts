import { spawn } from "node:child_process";

import { BRAND } from "../brand.js";

export interface UpdateManifest {
  version: string;
  dist?: { tarball?: string };
}

export interface UpdateCheckResult {
  currentVersion: string;
  latestVersion: string;
  updateAvailable: boolean;
  packageSpec: string;
}

export interface UpdateServiceOptions {
  registryUrl?: string;
  fetch?: typeof globalThis.fetch;
  runInstaller?: (packageSpec: string) => Promise<void>;
}

/** Explicit, auditable product updater. Checks are read-only; install requires a caller action. */
export class AtevaUpdateService {
  readonly #registryUrl: string;
  readonly #fetch: typeof globalThis.fetch;
  readonly #runInstaller: (packageSpec: string) => Promise<void>;

  constructor(options: UpdateServiceOptions = {}) {
    this.#registryUrl = options.registryUrl ?? "https://registry.npmjs.org/ateva-agent/latest";
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#runInstaller = options.runInstaller ?? installGlobally;
  }

  async check(): Promise<UpdateCheckResult> {
    const response = await this.#fetch(this.#registryUrl, {
      headers: { accept: "application/json", "user-agent": `${BRAND.cliName}/${BRAND.version}` },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`Update registry returned HTTP ${response.status}.`);
    const manifest = await response.json() as UpdateManifest;
    if (!isVersion(manifest.version)) throw new Error("Update registry returned an invalid version.");
    const packageSpec = manifest.dist?.tarball?.trim() || `${BRAND.cliName}@${manifest.version}`;
    return {
      currentVersion: BRAND.version,
      latestVersion: manifest.version,
      updateAvailable: compareVersions(manifest.version, BRAND.version) > 0,
      packageSpec,
    };
  }

  async install(check?: UpdateCheckResult): Promise<UpdateCheckResult> {
    const result = check ?? await this.check();
    if (result.updateAvailable) await this.#runInstaller(result.packageSpec);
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

async function installGlobally(packageSpec: string): Promise<void> {
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  await new Promise<void>((resolve, reject) => {
    const child = spawn(npm, ["install", "--global", "--save-exact", packageSpec], {
      stdio: "inherit",
      windowsHide: true,
    });
    child.once("error", reject);
    child.once("exit", (code) => code === 0
      ? resolve()
      : reject(new Error(`npm installer exited with code ${code ?? "unknown"}.`)));
  });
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
