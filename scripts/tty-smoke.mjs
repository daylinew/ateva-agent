import { spawn } from "node:child_process";

if (!process.stdin.isTTY || !process.stdout.isTTY) {
  console.error("tty-smoke must be launched from a real interactive terminal.");
  process.exit(2);
}

const child = spawn(process.execPath, [
  "--enable-source-maps",
  "dist/cli/index.js",
  "chat",
  "--no-session",
  ...process.argv.slice(2),
], {
  stdio: "inherit",
  windowsHide: false,
});
child.once("error", (error) => {
  console.error(error);
  process.exitCode = 1;
});
child.once("exit", (code) => {
  process.exitCode = code ?? 1;
});
