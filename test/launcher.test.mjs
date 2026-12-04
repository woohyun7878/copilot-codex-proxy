import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { Readable, Writable } from "node:stream";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import { checkCodexConfiguration, checkLocalPrerequisites, launcherPaths } from "../launcher-config.mjs";
import { createLauncherActions, LauncherError, safeFailure } from "../launcher-actions.mjs";
import { launcherOptions, runMenu } from "../launcher.mjs";

const execute = promisify(execFile);
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const directory = fs.mkdtempSync(path.join(process.env.COPILOT_PROXY_TEST_ROOT || os.tmpdir(), "copilot-launcher-"));
const config = path.join(directory, "config.toml");
const valid = `model_provider = "copilot-local"
model = "test-responses-model"
[model_providers.copilot-local]
base_url = "http://127.0.0.1:17688/v1"
wire_api = "responses"
env_key = "CODEX_COPILOT_PROXY_KEY"
requires_openai_auth = false
supports_websockets = false
`;
after(() => fs.rmSync(directory, { recursive: true, force: true }));

async function check(source, port) {
  fs.writeFileSync(config, source, { mode: 0o600 });
  const result = await checkCodexConfiguration(config, port);
  assert.equal(fs.readFileSync(config, "utf8"), source, "setup must not rewrite configuration");
  return result;
}

const failures = diagnostics => diagnostics.filter(item => item.status === "FAIL").map(item => item.id);

test("setup parses real TOML, remains read-only, and honors CODEX_HOME", async () => {
  assert.deepEqual(failures(await check(`${valid}
[unrelated]
text = """
wire_api = 'not a provider setting'
"""
values = [1, 2, 3] # legal unrelated TOML
date = 2026-12-03T12:00:00Z
`)), []);
  const env = { LOCALAPPDATA: directory, CODEX_HOME: path.join(directory, "custom-home") };
  assert.equal(launcherPaths(env, directory).config, path.join(env.CODEX_HOME, "config.toml"));
  const missing = path.join(directory, "missing.toml");
  assert.deepEqual(failures(await checkCodexConfiguration(missing)), ["config-file"]);
  assert.equal(fs.existsSync(missing), false);
});

test("setup rejects malformed and duplicate TOML without exposing parser source or secrets", async () => {
  for (const source of [
    `${valid}\nsecret = "synthetic-secret-never-print\n`,
    `model_provider = "copilot-local"\nmodel_provider = "synthetic-secret-never-print"\n`,
    `${valid}\n[model_providers.copilot-local]\nsecret = "synthetic-secret-never-print"\n`,
  ]) {
    const result = await check(source);
    assert.deepEqual(failures(result), ["config-syntax"]);
    assert.equal(JSON.stringify(result).includes("synthetic-secret-never-print"), false);
  }
});

test("setup does not accept comments or other tables as selected provider fields", async () => {
  const result = await check(valid
    .replace('wire_api = "responses"', '# wire_api = "responses"')
    .replace('env_key = "CODEX_COPILOT_PROXY_KEY"', '# env_key = "CODEX_COPILOT_PROXY_KEY"') +
    '\n[other]\nwire_api = "responses"\nenv_key = "CODEX_COPILOT_PROXY_KEY"\n');
  assert.deepEqual(failures(result), ["wire_api", "env_key"]);
  assert.ok(failures(await check(`[unrelated]\n${valid}`)).includes("provider"));
});

test("setup checks URL, port, provider, protocol, key variable, and boolean auth switches", async () => {
  for (const [before, replacement, id] of [
    ['model_provider = "copilot-local"', 'model_provider = "openai"', "provider"],
    ['http://127.0.0.1:17688/v1', 'http://localhost:17688/v1', "base_url"],
    ['wire_api = "responses"', 'wire_api = "chat"', "wire_api"],
    ['env_key = "CODEX_COPILOT_PROXY_KEY"', 'env_key = "OPENAI_API_KEY"', "env_key"],
    ['requires_openai_auth = false', 'requires_openai_auth = true', "requires_openai_auth"],
    ['supports_websockets = false', 'supports_websockets = "false"', "supports_websockets"],
    ['model = "test-responses-model"', 'model = "YOUR_AVAILABLE_RESPONSES_MODEL"', "model"],
  ]) {
    assert.ok(failures(await check(valid.replace(before, replacement))).includes(id), id);
  }
  assert.ok(failures(await check(valid, 17689)).includes("base_url"));
  assert.deepEqual(failures(await check(valid.replace("17688", "17689"), 17689)), []);
  assert.ok(failures(await check(`${valid}http_headers = { Authorization = "synthetic-secret-never-print" }\n`)).includes("auth-overrides"));
  assert.ok(failures(await check(`${valid}experimental_bearer_token = "synthetic-secret-never-print"\n`)).includes("auth-overrides"));
});

test("setup applies the configured default profile and refuses ambiguous provider overrides", async () => {
  const selected = `profile = "work"\n${valid}`;
  assert.deepEqual(failures(await check(`${selected}\n[profiles.work]\nmodel = "another-model"\n`)), []);
  assert.ok(failures(await check(`${selected}\n[profiles.work]\nmodel_provider = "openai"\n`)).includes("provider"));
  assert.ok(failures(await check(selected)).includes("profile"));
  assert.ok(failures(await check(`${selected}\n[profiles.work.model_providers.copilot-local]\nbase_url = "https://not-our-proxy.invalid"\n`)).includes("profile"));
  assert.deepEqual(failures(await check(`${valid}\n[profiles.unselected]\nmodel_provider = "openai"\n`)), []);
});

test("local prerequisite diagnostics validate private state without displaying credential values", () => {
  const paths = { key: path.join(directory, "local-key-fixture"), credentials: path.join(directory, "credentials-fixture.json") };
  assert.deepEqual(failures(checkLocalPrerequisites(paths, { version: "22.16.0" })), ["node", "local-key", "github-credentials"]);
  fs.writeFileSync(paths.key, "a".repeat(64), { mode: 0o600 });
  const credentials = { login: "synthetic-user", github_host: "github.com", access_token: "synthetic-secret-never-print" };
  fs.writeFileSync(paths.credentials, JSON.stringify(credentials), { mode: 0o600 });
  assert.deepEqual(failures(checkLocalPrerequisites(paths)), []);
  fs.writeFileSync(paths.credentials, JSON.stringify({ ...credentials, expires_at: 1 }));
  const expired = checkLocalPrerequisites(paths);
  assert.deepEqual(failures(expired), ["github-credentials"]);
  assert.equal(JSON.stringify(expired).includes(credentials.access_token), false);
  fs.writeFileSync(paths.credentials, JSON.stringify({ ...credentials, expires_at: 1, refresh_token: "synthetic-refresh" }));
  assert.deepEqual(failures(checkLocalPrerequisites(paths)), []);
});

function controlledAdapter({ state = "absent", checks = true, failure } = {}) {
  const events = [];
  const identity = { pid: 4242, started: "synthetic-start-identity" };
  const adapter = {
    async checkSetup({ codex }) {
      events.push(codex ? "check-codex" : "check-proxy");
      return [{ status: checks ? "PASS" : "FAIL", message: "Synthetic prerequisites" }];
    },
    async inspectProxy() { events.push("inspect"); return { state, identity }; },
    async startProxy() {
      events.push("start");
      if (failure === "start") throw new LauncherError("PROXY_EXITED");
      return identity;
    },
    async waitForProxy(started) {
      events.push(started ? "wait-started" : "wait-existing");
      if (failure === "wait") throw new LauncherError("PROXY_AUTH");
    },
    async startCodex() { events.push("desktop"); },
    async stopProxy(snapshot) {
      events.push("stop");
      assert.equal(snapshot, identity, "confirmation identity must be passed unchanged to the final verifier");
      if (failure === "stop") throw new LauncherError("PROXY_CHANGED");
    },
  };
  return { actions: createLauncherActions(adapter), events };
}

test("Open Codex orders prerequisites, startup, authenticated readiness, and Desktop launch", async () => {
  const { actions, events } = controlledAdapter();
  assert.equal((await actions.openCodex()).ok, true);
  assert.deepEqual(events, ["check-codex", "inspect", "start", "wait-started", "desktop"]);
  const existing = controlledAdapter({ state: "owned" });
  await existing.actions.openCodex();
  assert.deepEqual(existing.events, ["check-codex", "inspect", "wait-existing", "desktop"]);
});

test("failed prerequisites, unknown listeners, startup, and readiness block Desktop", async () => {
  const invalid = controlledAdapter({ checks: false });
  assert.equal((await invalid.actions.openCodex()).ok, false);
  assert.deepEqual(invalid.events, ["check-codex"]);
  for (const settings of [{ state: "unknown" }, { failure: "start" }, { failure: "wait" }]) {
    const { actions, events } = controlledAdapter(settings);
    await assert.rejects(actions.openCodex(), LauncherError);
    assert.equal(events.includes("desktop"), false);
    if (settings.state === "unknown") assert.equal(events.includes("start"), false);
    if (settings.failure === "start") assert.equal(events.includes("wait-started"), false);
  }
});

test("advanced starts stay independent: proxy needs no Codex and Start Codex never starts a proxy", async () => {
  const proxy = controlledAdapter();
  await proxy.actions.startProxy();
  assert.deepEqual(proxy.events, ["check-proxy", "inspect", "start", "wait-started"]);
  const absent = controlledAdapter();
  await assert.rejects(absent.actions.startCodex(), { code: "NO_PROXY" });
  assert.deepEqual(absent.events, ["check-codex", "inspect"]);
  const existing = controlledAdapter({ state: "owned" });
  await existing.actions.startCodex();
  assert.deepEqual(existing.events, ["check-codex", "inspect", "wait-existing", "desktop"]);
});

test("Kill proxy refuses unknown identity, defaults to cancel, and preserves confirmation identity", async () => {
  const unknown = controlledAdapter({ state: "unknown" });
  await assert.rejects(unknown.actions.killProxy(() => assert.fail("must not confirm an unknown process")), { code: "PROXY_IDENTITY" });
  const owned = controlledAdapter({ state: "owned" });
  await owned.actions.killProxy(() => false);
  assert.deepEqual(owned.events, ["inspect"]);
  await owned.actions.killProxy(identity => identity.pid === 4242);
  assert.deepEqual(owned.events, ["inspect", "inspect", "stop"]);
  const changed = controlledAdapter({ state: "owned", failure: "stop" });
  await assert.rejects(changed.actions.killProxy(() => true), { code: "PROXY_CHANGED" });
});

async function menu(input, actions) {
  let text = "";
  const output = new Writable({ write(chunk, encoding, callback) { text += chunk; callback(); } });
  await runMenu({ actions, input: Readable.from([input]), output });
  return text;
}

test("terminal menu dispatches normal and advanced actions, recovers from failures, and accepts Back/Exit", async () => {
  const events = [];
  const actions = Object.fromEntries(["setup", "openCodex", "startProxy", "startCodex"].map(action =>
    [action, async () => { events.push(action); return { ok: true, message: "Synthetic complete" }; }]));
  actions.openCodex = async () => { events.push("openCodex"); throw new Error("synthetic-secret-never-print"); };
  actions.killProxy = async confirm => {
    events.push(await confirm({ pid: 4242 }) ? "stop" : "cancel");
    return { ok: true, message: "Synthetic cancel" };
  };
  const text = await menu("bad\n1\n2\n3\n1\n2\n3\n\nb\n4\n", actions);
  assert.deepEqual(events, ["setup", "openCodex", "startProxy", "startCodex", "cancel"]);
  assert.match(text, /Invalid selection/);
  assert.match(text, /Main menu/);
  assert.match(text, /Menu closed/);
  assert.equal(text.includes("synthetic-secret-never-print"), false);
  assert.equal(safeFailure(new Error("synthetic-secret-never-print")).includes("synthetic-secret-never-print"), false);
});

test("EOF exits cleanly and never confirms a stop", async () => {
  const { actions, events } = controlledAdapter({ state: "owned" });
  assert.match(await menu("", actions), /Menu closed/);
  assert.match(await menu("3\n3\n", actions), /Cancelled/);
  assert.deepEqual(events, ["inspect"]);
  assert.throws(() => launcherOptions(["--port", "17688secret"]), /Invalid port/);
  assert.equal(launcherOptions(["--port", "17689", "--check"]).port, 17689);
});

test("the real CLI completes setup, start/reuse, and confirmed/cancelled stop with controlled Windows child stubs", { skip: process.platform !== "win32" }, async () => {
  const home = path.join(directory, "cli-state");
  const state = path.join(home, "CopilotCodexProxy", "state");
  fs.mkdirSync(state, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(state, "local-api-key"), "b".repeat(64), { mode: 0o600 });
  fs.writeFileSync(path.join(state, "github.json"), JSON.stringify({
    login: "synthetic-user", github_host: "github.com", access_token: "synthetic-secret-never-print",
  }), { mode: 0o600 });
  const cliConfig = valid.replace("17688", "17689");
  fs.writeFileSync(path.join(home, "config.toml"), cliConfig, { mode: 0o600 });
  const preload = `
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { promisify } from "node:util";
import { writeSync } from "node:fs";
const events = [];
let listening = false;
const identity = { pid: 4242, started: "synthetic-start-identity" };
const stub = () => { throw new Error("Uncontrolled child invocation"); };
stub[promisify.custom] = async (file, args) => {
  if (!args.some(argument => argument.endsWith("launcher-windows.ps1"))) throw new Error("Unexpected child");
  if (args.includes("-ExecutionPolicy")) throw new Error("Launcher must respect the configured execution policy");
  if (args[args.indexOf("-Port") + 1] !== "17689") throw new Error("Wrong port");
  const action = args[args.indexOf("-Action") + 1];
  events.push(action);
  let value = null;
  if (action === "CheckDesktop") value = { running: false };
  else if (action === "InspectProxy") value = listening ? { state: "owned", identity } : { state: "absent" };
  else if (action === "StartProxy") { listening = true; value = identity; }
  else if (action === "WaitProxy") value = { state: "owned", identity };
  else if (action === "StopProxy") {
    if (args[args.indexOf("-ExpectedStartedAt") + 1] !== identity.started) throw new Error("Wrong stop identity");
    listening = false;
  } else if (action !== "StartCodex") throw new Error("Unexpected action");
  return { stdout: JSON.stringify({ ok: true, value }), stderr: "" };
};
childProcess.execFile = stub;
syncBuiltinESMExports();
process.once("exit", () => writeSync(2, JSON.stringify(events)));
`;
  const operation = execute(process.execPath, [
    "--import", `data:text/javascript,${encodeURIComponent(preload)}`, path.join(root, "launcher.mjs"), "--port", "17689",
  ], {
    env: { ...process.env, LOCALAPPDATA: home, CODEX_HOME: home, NODE_OPTIONS: "" },
    timeout: 20_000, windowsHide: true,
  });
  operation.child.stdin.end("1\n2\n2\n3\n3\n\n3\ny\n4\n4\n");
  const result = await operation;
  assert.match(result.stdout, /Local setup checks passed/);
  assert.match(result.stdout, /Loopback target: 127\.0\.0\.1:17689/);
  assert.match(result.stdout, /on port 17689/);
  assert.match(result.stdout, /Cancelled\. Proxy left running/);
  assert.match(result.stdout, /Verified proxy stopped/);
  assert.equal(result.stdout.includes("synthetic-secret-never-print"), false);
  assert.deepEqual(JSON.parse(result.stderr), [
    "CheckDesktop", "CheckDesktop", "InspectProxy", "StartProxy", "WaitProxy", "StartCodex",
    "CheckDesktop", "InspectProxy", "WaitProxy", "StartCodex", "InspectProxy", "InspectProxy", "StopProxy",
  ]);
  assert.equal(fs.readFileSync(path.join(home, "config.toml"), "utf8"), cliConfig);
});

for (const runtime of process.platform === "win32" ? ["powershell.exe", "pwsh.exe"] : []) {
  let available = true;
  try {
    await execute(runtime, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "$null"]);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    available = false;
  }
  test(`${runtime}: standalone Desktop defaults and bridge custom ports preserve readiness, key inheritance, and fully-quit checks`, { skip: !available }, async () => {
    const home = path.join(directory, `${runtime}-desktop`);
    const state = path.join(home, "CopilotCodexProxy", "state");
    fs.mkdirSync(state, { recursive: true, mode: 0o700 });
    const key = "d".repeat(64);
    fs.writeFileSync(path.join(state, "local-api-key"), key, { mode: 0o600 });
    fs.writeFileSync(path.join(home, "synthetic-codex.exe"), "not an executable", { mode: 0o600 });
    const command = `
$ErrorActionPreference = 'Stop'
$global:fixtureHome = '${home.replaceAll("'", "''")}'
$global:running = $false
$global:probes = @()
$global:launched = @()
function Get-AppxPackage { param($Name) return @{ PackageFullName = 'Synthetic.Codex'; InstallLocation = $global:fixtureHome } }
function Get-AppxPackageManifest { param($Package) return @{ Package = @{ Applications = @{ Application = @{ Id = 'App'; Executable = 'synthetic-codex.exe' } } } } }
function Get-Process { param($ErrorAction) if ($global:running) { return @{ Path = (Join-Path $global:fixtureHome 'synthetic-codex.exe') } } }
function Invoke-RestMethod {
    param($Uri, $Headers, $TimeoutSec, $ErrorAction)
    if ($Headers.Authorization -cne ('Bearer ' + ('d' * 64))) { throw 'Incorrect inherited key' }
    $global:probes += [string]$Uri
    return @{ status = 'ok'; provider = 'github-copilot' }
}
function Start-Process {
    param($FilePath)
    if ($env:CODEX_COPILOT_PROXY_KEY -cne ('d' * 64)) { throw 'Missing Desktop key' }
    if ($global:probes.Count -ne ($global:launched.Count + 1)) { throw 'Desktop opened before readiness' }
    $global:launched += $FilePath
}
& '${path.join(root, "start-codex.ps1").replaceAll("'", "''")}'
. '${path.join(root, "launcher-windows.ps1").replaceAll("'", "''")}' -Action StartCodex -Port 17689
$null = Invoke-LauncherWindowsAction
if ($global:probes.Count -ne 2 -or $global:probes[0] -cne 'http://127.0.0.1:17688/health' -or
    $global:probes[1] -cne 'http://127.0.0.1:17689/health' -or $global:launched.Count -ne 2) { throw 'Desktop launch contract changed' }
$global:running = $true
$refused = $false
try { $null = Invoke-LauncherWindowsAction } catch { $refused = $_.Exception.Message -eq 'DESKTOP_RUNNING' }
if (!$refused -or $global:launched.Count -ne 2) { throw 'Running Desktop was not refused' }
'STANDALONE_CONTRACT_PASSED'
`;
    const result = await execute(runtime, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command], {
      env: { ...process.env, LOCALAPPDATA: home }, timeout: 15_000, windowsHide: true,
    });
    assert.match(result.stdout, /STANDALONE_CONTRACT_PASSED/);
    assert.equal(result.stdout.includes(key), false);
  });
  test(`${runtime}: launcher readiness authenticates locally and rejects auth or malformed health failures`, { skip: !available }, async () => {
    const home = path.join(directory, runtime.replace(".exe", ""));
    const state = path.join(home, "CopilotCodexProxy", "state");
    fs.mkdirSync(state, { recursive: true, mode: 0o700 });
    const key = "c".repeat(64);
    fs.writeFileSync(path.join(state, "local-api-key"), key, { mode: 0o600 });
    let response = "healthy";
    let requests = 0;
    const server = http.createServer((request, reply) => {
      requests++;
      assert.equal(request.url, "/health");
      assert.equal(request.headers.authorization, `Bearer ${key}`);
      reply.writeHead(response === "unauthorized" ? 401 : 200, { "Content-Type": "application/json" });
      reply.end(JSON.stringify(response === "healthy"
        ? { status: "ok", provider: "github-copilot" }
        : { status: "wrong", provider: "unrelated", secret: "synthetic-secret-never-print" }));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      for (response of ["healthy", "unauthorized", "malformed"]) {
        const command = `
$ErrorActionPreference = 'Stop'
. '${path.join(root, "launcher-windows.ps1").replaceAll("'", "''")}'
function Get-CopilotProxySnapshot { param($ProxyPort, $Executable) return @{ state = 'owned' } }
try {
    $snapshot = Wait-LauncherProxy -ProxyPort ${server.address().port} -Executable '${process.execPath.replaceAll("'", "''")}'
    Write-Output $snapshot.state
} catch { Write-Output $_.Exception.Message }
`;
        const result = await execute(runtime, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command], {
          env: { ...process.env, LOCALAPPDATA: home }, timeout: 15_000, windowsHide: true,
        });
        assert.equal(result.stdout.trim(), response === "healthy" ? "owned" : response === "unauthorized" ? "PROXY_AUTH" : "PROXY_NOT_READY");
        assert.equal(result.stdout.includes("synthetic-secret-never-print"), false);
      }
      assert.equal(requests, 3, "terminal health errors must not be retried");
    } finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  });
  test(`${runtime}: safe stop validates exact script, executable, user, port, and process start identity`, { skip: !available }, async () => {
    const quote = value => `'${value.replaceAll("'", "''")}'`;
    const command = `
$ErrorActionPreference = 'Stop'
. ${quote(path.join(root, "launcher-windows.ps1"))}
$script:node = ${quote(process.execPath)}
$script:server = ${quote(path.join(root, "server.mjs"))}
$script:started = [DateTime]::UtcNow
$script:owner = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$script:stopped = @()
$script:line = '"' + $script:node + '" "' + $script:server + '" --port 17688'
$script:exe = $script:node
$script:address = '127.0.0.1'
function Get-NetTCPConnection { param($State, $ErrorAction) [PSCustomObject]@{ LocalPort = 17688; LocalAddress = $script:address; OwningProcess = 4242 } }
function Get-CimInstance { param($ClassName, $Filter, $ErrorAction) [PSCustomObject]@{ ProcessId = 4242; ExecutablePath = $script:exe; CommandLine = $script:line; CreationDate = $script:started.AddTicks(-5) } }
function Invoke-CimMethod { param($InputObject, $MethodName, $ErrorAction) @{ ReturnValue = 0; Sid = $script:owner } }
function Get-Process {
    param($Id, $ErrorAction)
    $target = [PSCustomObject]@{ Path = $script:node; StartTime = $script:started }
    $target | Add-Member -MemberType ScriptMethod -Name WaitForExit -Value { param($milliseconds) return $true }
    return $target
}
function Stop-Process { param($Id, $ErrorAction) $script:stopped += $Id }
function Assert-Refused {
    param([string]$ExpectedStart)
    $before = $script:stopped.Count
    $refused = $false
    try { Stop-CopilotProxy -ProxyPort 17688 -Executable $script:node -ProcessId 4242 -ProcessStartedAt $ExpectedStart } catch { $refused = $true }
    if (!$refused -or $script:stopped.Count -ne $before) { throw 'Unsafe stop was not refused' }
}
$snapshot = Get-CopilotProxySnapshot -ProxyPort 17688 -Executable $script:node
if ($snapshot.state -ne 'owned') { throw 'Exact identity was not accepted' }
Stop-CopilotProxy -ProxyPort 17688 -Executable $script:node -ProcessId 4242 -ProcessStartedAt $snapshot.identity.started
if ($script:stopped.Count -ne 1 -or $script:stopped[0] -ne 4242) { throw 'Owned stop failed' }
Assert-Refused -ExpectedStart 'changed-start-identity'
$script:line = '"' + $script:node + '" "C:\\unrelated\\server.mjs" --port 17688'
Assert-Refused -ExpectedStart $snapshot.identity.started
$script:line = '"' + $script:node + '" "' + $script:server + '" --port 17689'
Assert-Refused -ExpectedStart $snapshot.identity.started
$script:line = '"' + $script:node + '" "' + $script:server + '" --port 17688 extra'
Assert-Refused -ExpectedStart $snapshot.identity.started
$script:line = '"' + $script:node + '" "server.mjs" --port 17688'
Assert-Refused -ExpectedStart $snapshot.identity.started
$script:line = '"' + $script:node + '" "' + $script:server + '" --port 17688'
$script:exe = 'C:\\unrelated\\node.exe'
Assert-Refused -ExpectedStart $snapshot.identity.started
$script:exe = $script:node
$script:owner = 'S-1-0-0'
Assert-Refused -ExpectedStart $snapshot.identity.started
$script:owner = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$script:address = '0.0.0.0'
Assert-Refused -ExpectedStart $snapshot.identity.started
$script:address = '127.0.0.1'
$script:started = $script:started.AddSeconds(1)
Assert-Refused -ExpectedStart $snapshot.identity.started
'SAFE_STOP_CASES_PASSED'
`;
    const result = await execute(runtime, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command], { timeout: 30_000, windowsHide: true });
    assert.match(result.stdout, /SAFE_STOP_CASES_PASSED/);
  });
}
