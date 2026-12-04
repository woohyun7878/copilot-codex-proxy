import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { defaultPort } from "./launcher-config.mjs";
import { createLauncherActions, safeFailure } from "./launcher-actions.mjs";
import { windowsAdapter } from "./launcher-windows.mjs";

export async function runMenu({ actions, input = process.stdin, output = process.stdout, signal, port = defaultPort } = {}) {
  const lines = createInterface({ input, crlfDelay: Infinity, terminal: false });
  const iterator = lines[Symbol.asyncIterator]();
  const close = () => lines.close();
  signal?.addEventListener("abort", close, { once: true });
  const write = text => output.write(`${text}\n`);
  async function prompt(text) {
    output.write(text);
    const line = await iterator.next();
    return line.done ? null : line.value.trim().toLowerCase();
  }
  async function perform(action) {
    write("\n[INFO] Working...");
    try {
      const result = await action();
      for (const item of result.diagnostics ?? []) write(`[${item.status}] ${item.message}`);
      if (result.message) write(`[${result.ok ? "PASS" : "FAIL"}] ${result.message}`);
      else write(result.ok ? "[PASS] Local setup checks passed." : "[FAIL] Fix the failed checks above, then try again.");
    } catch (error) {
      write(`[FAIL] ${safeFailure(error)}`);
    }
  }
  let advanced = false;
  write("Copilot Codex Proxy");
  write("Terminal launcher | Windows Desktop");
  write(`Loopback target: 127.0.0.1:${port}`);
  write("Closing this menu leaves the proxy running. Ctrl+C or EOF exits.");
  try {
    while (!signal?.aborted) {
      write(advanced
        ? "\nAdvanced\n  1. Start proxy\n  2. Start Codex\n  3. Kill proxy\n  4. Back"
        : "\nMain menu\n  1. Setup check\n  2. Open Codex\n  3. Advanced\n  4. Exit");
      const choice = await prompt(advanced ? "Advanced [1-4, b=Back, q=Exit]: " : "Choose [1-4, q=Exit]: ");
      if (choice === null || choice === "q" || (!advanced && choice === "4")) break;
      if (advanced && (choice === "4" || choice === "b")) {
        advanced = false;
      } else if (!advanced && choice === "3") {
        advanced = true;
      } else {
        const action = advanced
          ? { "1": actions.startProxy, "2": actions.startCodex, "3": () => actions.killProxy(async identity =>
            ["y", "yes"].includes(await prompt(`Stop verified proxy PID ${identity.pid} on port ${port}? [y/N]: `))) }[choice]
          : { "1": actions.setup, "2": actions.openCodex }[choice];
        if (action) await perform(action);
        else write("[INFO] Invalid selection. Enter a listed number, b for Back, or q to exit.");
      }
    }
  } finally {
    lines.close();
    signal?.removeEventListener("abort", close);
  }
  write("\nMenu closed. Any running proxy was left running.");
}

export function launcherOptions(args) {
  let port = defaultPort;
  let check = false;
  let help = false;
  for (let index = 0; index < args.length; index++) {
    const argument = args[index];
    if (argument === "--port") {
      const raw = args[++index];
      if (!/^\d+$/.test(raw ?? "")) throw new Error("Invalid port");
      port = Number(raw);
    } else if (argument === "--check") check = true;
    else if (argument === "--help" || argument === "-h") help = true;
    else throw new Error("Invalid option");
  }
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("Invalid port");
  return { port, check, help };
}

async function main() {
  let options;
  try {
    options = launcherOptions(process.argv.slice(2));
  } catch {
    process.stderr.write("Usage: node launcher.mjs [--port 17688] [--check]\nPort must be 1024-65535.\n");
    process.exitCode = 1;
    return;
  }
  if (options.help) {
    process.stdout.write("Copilot Codex Proxy terminal launcher (Windows)\nnode launcher.mjs [--port 17688] [--check]\n--check is read-only and does not start the proxy or authenticate.\n");
    return;
  }
  const abort = new AbortController();
  const cancel = () => abort.abort();
  process.once("SIGINT", cancel);
  const actions = createLauncherActions(windowsAdapter({ port: options.port, signal: abort.signal }),
    message => process.stdout.write(`[INFO] ${message}\n`));
  try {
    if (options.check) {
      const result = await actions.setup();
      for (const item of result.diagnostics) process.stdout.write(`[${item.status}] ${item.message}\n`);
      process.exitCode = result.ok ? 0 : 1;
    } else {
      await runMenu({ actions, signal: abort.signal, port: options.port });
    }
  } catch (error) {
    process.stderr.write(`[FAIL] ${safeFailure(error)}\n`);
    process.exitCode = 1;
  } finally {
    process.removeListener("SIGINT", cancel);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
