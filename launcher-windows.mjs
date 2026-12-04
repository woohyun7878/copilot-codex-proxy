import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { checkCodexConfiguration, checkLocalPrerequisites, launcherPaths } from "./launcher-config.mjs";
import { LauncherError } from "./launcher-actions.mjs";

const execute = promisify(execFile);
const root = path.dirname(fileURLToPath(import.meta.url));

export function windowsAdapter({ port, signal, env = process.env } = {}) {
  const paths = launcherPaths(env);
  async function windows(action, parameters = []) {
    if (process.platform !== "win32") throw new LauncherError("WINDOWS_REQUIRED");
    const shell = path.join(env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    let stdout;
    try {
      ({ stdout } = await execute(shell, [
        "-NoLogo", "-NoProfile", "-NonInteractive",
        "-File", path.join(root, "launcher-windows.ps1"),
        "-Action", action, "-Port", String(port), "-NodePath", process.execPath,
        ...parameters,
      ], { env, windowsHide: true, signal, maxBuffer: 256 * 1024 }));
    } catch (error) {
      if (error.name === "AbortError") throw error;
      stdout = error.stdout;
    }
    let result;
    try {
      result = JSON.parse(stdout?.trim());
    } catch {
      throw new LauncherError("WINDOWS_ACTION_FAILED");
    }
    if (!result.ok) throw new LauncherError(result.code);
    return result.value;
  }

  return {
    async checkSetup({ codex }) {
      const diagnostics = checkLocalPrerequisites(paths);
      diagnostics.push({
        id: "windows", status: process.platform === "win32" ? "PASS" : "FAIL",
        message: "The terminal launcher targets Windows PowerShell and Codex Desktop.",
      });
      const required = ["server.mjs", "start-proxy.ps1", "wait-proxy.ps1", "launcher-windows.ps1"];
      if (codex) required.push("start-codex.ps1", "codex-desktop.ps1");
      diagnostics.push({
        id: "scripts", status: required.every(file => fs.existsSync(path.join(root, file))) ? "PASS" : "FAIL",
        message: "Required proxy and launcher scripts must be present in this installation.",
      });
      if (codex) {
        diagnostics.push(...await checkCodexConfiguration(paths.config, port));
        try {
          const desktop = await windows("CheckDesktop");
          diagnostics.push({ id: "desktop", status: "PASS", message: "Codex Desktop is installed for this Windows user." });
          diagnostics.push({
            id: "desktop-stopped", status: desktop.running ? "FAIL" : "PASS",
            message: "Fully quit Codex Desktop before opening it with a new proxy environment.",
          });
        } catch (error) {
          diagnostics.push({ id: "desktop", status: "FAIL", message: error instanceof LauncherError ? error.message : "Codex Desktop could not be checked." });
        }
      }
      diagnostics.push({
        id: "offline-scope", status: "INFO",
        message: "Offline check only: entitlement, model availability, network, and project/managed/launch-time overrides are unverified.",
      });
      return diagnostics;
    },
    inspectProxy: () => windows("InspectProxy"),
    startProxy: () => windows("StartProxy"),
    waitForProxy: started => windows("WaitProxy", started
      ? ["-StartedProcessId", String(started.pid), "-StartedAt", started.started] : []),
    startCodex: () => windows("StartCodex"),
    stopProxy: identity => windows("StopProxy", [
      "-ExpectedProcessId", String(identity.pid), "-ExpectedStartedAt", identity.started,
    ]),
  };
}
