#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");
const DEFAULT_PORT = 4310;

function openBrowser(url) {
  const isWin = process.platform === "win32";
  const cmd = isWin ? "cmd" : process.platform === "darwin" ? "open" : "xdg-open";
  const args = isWin ? ["/c", "start", "", url] : [url];
  const child = spawn(cmd, args, { stdio: "ignore", detached: true });
  child.unref();
}

function runSetup(extraArgs) {
  const py = process.platform === "win32" ? "python" : "python3";
  const child = spawn(py, ["scripts/setup.py", ...extraArgs], {
    cwd: ROOT_DIR,
    stdio: "inherit",
    shell: process.platform === "win32",
  });
  child.on("exit", (code) => process.exit(code ?? 0));
}

function startServices(port, shouldOpen) {
  const envFile = path.join(ROOT_DIR, ".env");
  if (!fs.existsSync(envFile)) {
    console.log("[i] .env belum ada, menjalankan setup awal terlebih dahulu...");
  }

  const py = process.platform === "win32" ? "python" : "python3";
  const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";

  const backend = spawn(py, ["backend/main.py"], {
    cwd: ROOT_DIR,
    stdio: "inherit",
    shell: process.platform === "win32",
    env: {
      ...process.env,
      WORKSPACE_PATH: process.env.WORKSPACE_PATH || process.cwd(),
    },
  });

  const frontend = spawn(npmCmd, ["run", "dev", "--", `--port=${port}`], {
    cwd: ROOT_DIR,
    stdio: "inherit",
    shell: process.platform === "win32",
  });

  const url = `http://localhost:${port}`;
  console.log(`\n[Kibi Orchestra] Backend: http://localhost:8000 | Frontend: ${url}\n`);

  if (shouldOpen) {
    setTimeout(() => openBrowser(url), 2500);
  }

  const shutdown = () => {
    backend.kill();
    frontend.kill();
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  backend.on("exit", (code) => {
    if (code && code !== 0) {
      frontend.kill();
      process.exit(code);
    }
  });
}

const args = process.argv.slice(2);
if (args.includes("-h") || args.includes("--help")) {
  console.log(`Kibi Orchestra CLI

Usage:
  kibi-orchestra              Start backend & frontend (port ${DEFAULT_PORT}) and open browser
  kibi-orchestra setup        Run all-in-one setup wizard
  kibi-orchestra --no-open    Start without opening browser
  kibi-orchestra --port=4310  Override frontend port`);
  process.exit(0);
}

if (args[0] === "setup") {
  runSetup(args.slice(1));
} else {
  const portArg = args.find((a) => a.startsWith("--port="));
  const port = portArg ? Number(portArg.split("=")[1]) || DEFAULT_PORT : DEFAULT_PORT;
  const shouldOpen = !args.includes("--no-open");
  startServices(port, shouldOpen);
}
