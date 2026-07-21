import { appendFile, mkdir } from "node:fs/promises";
import { spawn } from "node:child_process";
import { dirname, resolve } from "node:path";

const options = parseArgs(process.argv.slice(2));
const deadline = Date.now() + options.hours * 60 * 60 * 1000;
const logFile = resolve(options.log);
await mkdir(dirname(logFile), { recursive: true });
let iteration = 0;
let failures = 0;

do {
  for (const model of options.models) {
    if (Date.now() >= deadline) break;
    iteration += 1;
    const startedAt = Date.now();
    const result = await run([
      "--enable-source-maps",
      "dist/cli/index.js",
      "run",
      "--json",
      "--no-session",
      "--model",
      model,
      options.prompt,
    ], options.timeoutMs);
    if (result.exitCode !== 0) failures += 1;
    await appendFile(logFile, JSON.stringify({
      timestamp: new Date().toISOString(),
      iteration,
      model,
      durationMs: Date.now() - startedAt,
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      spawnError: result.spawnError,
      peakAgentRssBytes: result.peakAgentRssBytes,
      runnerRssBytes: process.memoryUsage().rss,
    }) + "\n");
  }
} while (Date.now() < deadline && failures < options.maxFailures);

console.log(JSON.stringify({ iterations: iteration, failures, logFile }, null, 2));
process.exitCode = failures === 0 ? 0 : 1;

function run(args, timeoutMs) {
  return new Promise((resolveRun) => {
    let child;
    try {
      child = spawn(process.execPath, args, { stdio: "inherit", windowsHide: true });
    } catch (error) {
      resolveRun({ exitCode: null, timedOut: false, peakAgentRssBytes: 0, spawnError: error.message });
      return;
    }
    let timedOut = false;
    let settled = false;
    let peakAgentRssBytes = 0;
    let samplePromise = Promise.resolve();
    let forceKillTimer;

    const collectRss = () => {
      samplePromise = samplePromise.catch(() => undefined).then(async () => {
        if (!child.pid) return;
        peakAgentRssBytes = Math.max(peakAgentRssBytes, await readProcessRssBytes(child.pid));
      });
    };
    const rssTimer = setInterval(collectRss, 5_000);
    rssTimer.unref();
    const firstSampleTimer = setTimeout(collectRss, 250);
    firstSampleTimer.unref();

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(firstSampleTimer);
      clearInterval(rssTimer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      void samplePromise.finally(() => resolveRun({
        ...result,
        timedOut,
        peakAgentRssBytes,
      }));
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      forceKillTimer = setTimeout(() => child.kill("SIGKILL"), 5_000);
      forceKillTimer.unref();
    }, timeoutMs);
    timer.unref();

    child.once("error", (error) => finish({ exitCode: null, spawnError: error.message }));
    child.once("exit", (exitCode) => finish({ exitCode }));
  });
}

function readProcessRssBytes(pid) {
  return new Promise((resolveRss) => {
    const windows = process.platform === "win32";
    const executable = windows ? "powershell.exe" : "ps";
    const args = windows
      ? ["-NoProfile", "-NonInteractive", "-Command", `try { (Get-Process -Id ${pid} -ErrorAction Stop).WorkingSet64 } catch { exit 0 }`]
      : ["-o", "rss=", "-p", String(pid)];
    let probe;
    try {
      probe = spawn(executable, args, {
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      resolveRss(0);
      return;
    }
    let output = "";
    let finished = false;
    const finish = (value) => {
      if (finished) return;
      finished = true;
      resolveRss(value);
    };
    probe.stdout.setEncoding("utf8");
    probe.stdout.on("data", (chunk) => {
      if (output.length < 1024) output += chunk;
    });
    probe.once("error", () => finish(0));
    probe.once("close", () => {
      const value = Number.parseInt(output.trim(), 10);
      finish(Number.isFinite(value) ? value * (windows ? 1 : 1024) : 0);
    });
  });
}

function parseArgs(args) {
  const result = {
    hours: 12,
    models: [],
    prompt: "Inspect the current project, run a small read-only diagnostic, and summarize the result.",
    log: ".ateva-agent/soak/results.jsonl",
    timeoutMs: 60 * 60 * 1000,
    maxFailures: 3,
  };
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index];
    if (value === "--hours") result.hours = Number(args[++index]);
    else if (value === "--model") result.models.push(args[++index]);
    else if (value === "--prompt") result.prompt = args[++index];
    else if (value === "--log") result.log = args[++index];
    else if (value === "--timeout-ms") result.timeoutMs = Number(args[++index]);
    else if (value === "--max-failures") result.maxFailures = Number(args[++index]);
    else throw new Error(`Unknown soak option: ${value}`);
  }
  if (result.models.length === 0) throw new Error("Pass at least one --model provider/model.");
  if (!(result.hours > 0) || !(result.timeoutMs > 0) || !(result.maxFailures > 0)) {
    throw new Error("Soak durations and failure limits must be positive.");
  }
  return result;
}
