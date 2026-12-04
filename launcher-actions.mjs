const messages = {
  WINDOWS_REQUIRED: "This launcher needs Windows and Windows PowerShell. The proxy itself is unchanged.",
  WINDOWS_ACTION_FAILED: "Windows action failed. Check this installation's scripts and Windows permissions.",
  DESKTOP_MISSING: "Codex Desktop is not installed for this Windows user.",
  DESKTOP_INVALID: "Codex Desktop's executable could not be located. Repair its installation.",
  DESKTOP_RUNNING: "Fully quit Codex Desktop, then try again so it can inherit the local proxy key.",
  LOCAL_KEY_INVALID: "Local proxy key is missing or invalid. Complete README Windows authentication setup.",
  LISTENER_UNKNOWN: "The port has an unverified listener. Nothing was started or stopped. Inspect it manually or use another configured port.",
  NO_PROXY: "No proxy is listening. Use Open Codex or Advanced > Start proxy first.",
  PROXY_AUTH: "Proxy authentication failed. Verify the local key and this installation; Desktop was not opened.",
  PROXY_EXITED: "The proxy terminal exited before readiness. Check authentication, network access, and its terminal output.",
  PROXY_NOT_READY: "Proxy readiness failed or timed out. Inspect its terminal; Desktop was not opened.",
  PROXY_IDENTITY: "Proxy identity could not be verified for this installation and user. Nothing was stopped.",
  PROXY_CHANGED: "The proxy changed or exited after confirmation. Nothing was stopped.",
  STOP_FAILED: "The verified proxy could not be stopped. Check Windows permissions and its terminal.",
  CANCELLED: "Cancelled. A started proxy is left running; use Advanced > Kill proxy if needed.",
};

export class LauncherError extends Error {
  constructor(code) {
    super(messages[code] ?? messages.WINDOWS_ACTION_FAILED);
    this.code = Object.hasOwn(messages, code) ? code : "WINDOWS_ACTION_FAILED";
  }
}

export function safeFailure(error) {
  return error instanceof LauncherError ? error.message
    : error?.name === "AbortError" ? messages.CANCELLED : messages.WINDOWS_ACTION_FAILED;
}

export function createLauncherActions(adapter, progress = () => {}) {
  async function check(codex) {
    const diagnostics = await adapter.checkSetup({ codex });
    return { ok: !diagnostics.some(item => item.status === "FAIL"), diagnostics };
  }

  async function ready(startIfMissing) {
    const snapshot = await adapter.inspectProxy();
    if (snapshot.state !== "absent" && snapshot.state !== "owned") throw new LauncherError("LISTENER_UNKNOWN");
    let started;
    if (snapshot.state === "absent") {
      if (!startIfMissing) throw new LauncherError("NO_PROXY");
      progress("Starting proxy in its own terminal...");
      started = await adapter.startProxy();
    } else {
      progress("Reusing this installation's proxy...");
    }
    progress("Waiting for authenticated local readiness...");
    await adapter.waitForProxy(started);
  }

  return {
    setup: () => check(true),
    async openCodex() {
      const result = await check(true);
      if (!result.ok) return result;
      await ready(true);
      progress("Opening Codex Desktop with the local proxy key...");
      await adapter.startCodex();
      return { ...result, message: "Codex Desktop launch requested. Start a new local chat." };
    },
    async startProxy() {
      const result = await check(false);
      if (!result.ok) return result;
      await ready(true);
      return { ...result, message: "Proxy is ready. Closing the menu leaves its terminal running." };
    },
    async startCodex() {
      const result = await check(true);
      if (!result.ok) return result;
      await ready(false);
      await adapter.startCodex();
      return { ...result, message: "Codex Desktop launch requested; no proxy was started." };
    },
    async killProxy(confirm) {
      const snapshot = await adapter.inspectProxy();
      if (snapshot.state === "absent") return { ok: true, message: "No proxy is listening on this port." };
      if (snapshot.state !== "owned") throw new LauncherError("PROXY_IDENTITY");
      if (!await confirm(snapshot.identity)) return { ok: true, message: "Cancelled. Proxy left running." };
      await adapter.stopProxy(snapshot.identity);
      return { ok: true, message: "Verified proxy stopped. Codex Desktop was not stopped." };
    },
  };
}
