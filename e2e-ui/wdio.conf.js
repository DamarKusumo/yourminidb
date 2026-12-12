import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
// Debug binary is a dev client: it loads devUrl http://localhost:1420,
// so the Vite dev server must be up (same as `tauri dev` does via beforeDevCommand).
const appBinaryPath = path.resolve(here, "../src-tauri/target/debug/yourminidb.exe");
const DEV_URL = "http://localhost:1420";

/** @type {import('node:child_process').ChildProcess | null} */
let vite = null;

async function devServerUp() {
  try {
    const res = await fetch(DEV_URL, { method: "HEAD" });
    return res.ok || res.status === 405;
  } catch {
    return false;
  }
}

async function ensureDevServer() {
  if (await devServerUp()) return; // reuse a dev server the user already runs
  const viteBin = path.join(repoRoot, "node_modules", "vite", "bin", "vite.js");
  vite = spawn(process.execPath, [viteBin], {
    cwd: repoRoot,
    stdio: ["ignore", "pipe", "pipe"],
  });
  vite.stdout.on("data", (d) => process.stdout.write(`[vite] ${d}`));
  vite.stderr.on("data", (d) => process.stderr.write(`[vite] ${d}`));
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    if (await devServerUp()) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("vite dev server did not come up on " + DEV_URL);
}

function stopDevServer() {
  if (vite && !vite.killed) vite.kill();
  vite = null;
}

export const config = {
  runner: "local",
  specs: [
    "./test/critical-path.test.js",
    "./test/row-crud.test.js",
    "./test/backup-restore.test.js",
    "./test/grid-query.test.js",
  ],
  maxInstances: 1,
  logLevel: "warn",
  waitforTimeout: 15000,
  connectionRetryTimeout: 30000,
  connectionRetryCount: 1,
  // browserName 'tauri' is understood by @wdio/tauri-service.
  // 'accept': native confirm() in the cleanup is auto-accepted (no prompt
  // endpoint involved), so delete-connection proceeds without acceptAlert.
  capabilities: [{ browserName: "tauri", unhandledPromptBehavior: "accept" }],
  framework: "mocha",
  reporters: ["spec"],
  mochaOpts: { ui: "bdd", timeout: 180000 },
  services: [
    ["tauri", { appBinaryPath, driverProvider: "external" }],
  ],
  onPrepare: async () => {
    await ensureDevServer();
  },
  onComplete: () => {
    stopDevServer();
    // The service sometimes leaves the native Edge driver behind; reap it so
    // runs don't accumulate orphan msedgedriver processes.
    if (process.platform === "win32") {
      spawn("taskkill", ["/IM", "msedgedriver.exe", "/F"], {
        stdio: "ignore",
      }).on("error", () => {});
    }
  },
};
