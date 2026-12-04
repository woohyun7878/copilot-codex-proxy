import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const defaultPort = 17688;
export const keyEnvironmentVariable = "CODEX_COPILOT_PROXY_KEY";

const table = value => value !== null && typeof value === "object" &&
  !Array.isArray(value) && Object.prototype.toString.call(value) === "[object Object]";
const diagnostic = (id, passed, message) => ({ id, status: passed ? "PASS" : "FAIL", message });

export function launcherPaths(env = process.env, home = os.homedir()) {
  const state = path.join(env.LOCALAPPDATA ?? path.join(home, ".local", "share"), "CopilotCodexProxy", "state");
  return {
    config: path.join(env.CODEX_HOME || path.join(home, ".codex"), "config.toml"),
    key: path.join(state, "local-api-key"),
    credentials: path.join(state, "github.json"),
  };
}

function readPrivateFile(file) {
  if (fs.statSync(file).size > 1024 * 1024) throw new Error("File is too large");
  return fs.readFileSync(file, "utf8");
}

export function checkLocalPrerequisites(paths, { version = process.versions.node, now = Date.now() } = {}) {
  const [major, minor] = version.split(".").map(Number);
  const results = [
    diagnostic("node", major > 22 || (major === 22 && minor >= 17), "Node.js 22.17 or newer is required."),
  ];
  try {
    if (!/^[a-f0-9]{64}$/.test(readPrivateFile(paths.key).trim())) throw new Error();
    results.push(diagnostic("local-key", true, "Local proxy key is present and valid; it is not displayed."));
  } catch {
    results.push(diagnostic("local-key", false, "Local proxy key is missing or invalid. Complete README Windows authentication setup."));
  }
  try {
    const credentials = JSON.parse(readPrivateFile(paths.credentials));
    if (
      typeof credentials.login !== "string" || !credentials.login.trim() ||
      credentials.github_host !== "github.com" ||
      typeof credentials.access_token !== "string" || !credentials.access_token.trim() ||
      (credentials.expires_at != null && (!Number.isFinite(credentials.expires_at) || credentials.expires_at <= 0))
    ) throw new Error();
    if (
      credentials.expires_at && credentials.expires_at <= now + 300_000 &&
      (typeof credentials.refresh_token !== "string" || !credentials.refresh_token)
    ) {
      results.push(diagnostic("github-credentials", false, "Stored GitHub login is expired or expiring without a refresh token. Run authenticate.mjs explicitly."));
    } else {
      results.push(diagnostic("github-credentials", true, "Dedicated GitHub credentials are present; online validity is not checked."));
    }
  } catch {
    results.push(diagnostic("github-credentials", false, "Dedicated GitHub credentials are missing or invalid. Run authenticate.mjs explicitly."));
  }
  return results;
}

export async function checkCodexConfiguration(file, port = defaultPort) {
  let source;
  try {
    source = readPrivateFile(file);
  } catch (error) {
    return [diagnostic("config-file", false, error.code === "ENOENT"
      ? "config.toml is missing. Configure CODEX_HOME\\config.toml (default: ~\\.codex\\config.toml); see README."
      : "config.toml cannot be read safely. Check its permissions and size (maximum 1 MiB).")];
  }
  let parse;
  try {
    ({ parse } = await import("smol-toml"));
  } catch {
    return [diagnostic("toml-parser", false, "Install launcher dependencies first: pnpm install --frozen-lockfile (or npm install).")];
  }
  let config;
  try {
    config = parse(source);
  } catch {
    // Parser errors can include the source line, which may contain a credential.
    return [diagnostic("config-syntax", false, "config.toml is not valid TOML. Fix its syntax or duplicate definitions; file contents are not displayed.")];
  }

  const results = [diagnostic("config-syntax", true, "config.toml parsed successfully as TOML (read-only).")];
  let profile = {};
  if (Object.hasOwn(config, "profile")) {
    if (
      typeof config.profile !== "string" || !config.profile ||
      !table(config.profiles) || !Object.hasOwn(config.profiles, config.profile) ||
      !table(config.profiles[config.profile])
    ) {
      results.push(diagnostic("profile", false, "The selected profile must name an existing [profiles.<name>] table."));
    } else {
      profile = config.profiles[config.profile];
      results.push(diagnostic("profile", !Object.hasOwn(profile, "model_providers"),
        Object.hasOwn(profile, "model_providers")
          ? "Move provider definitions out of the selected profile into the root [model_providers.copilot-local] table."
          : "The configured default profile's model and provider overrides are included."));
    }
  }
  const selected = field => Object.hasOwn(profile, field) ? profile[field] : config[field];
  results.push(diagnostic("provider", selected("model_provider") === "copilot-local",
    'The effective model_provider must be "copilot-local".'));
  const model = selected("model");
  results.push(diagnostic("model", typeof model === "string" && /^[a-z0-9._:/-]{1,200}$/i.test(model) &&
    !/^(?:YOUR_|REPLACE_|MODEL_HERE|<)/i.test(model),
  "Set an actual Responses-capable model ID; placeholders and aliases are not verified online."));

  const provider = table(config.model_providers) && Object.hasOwn(config.model_providers, "copilot-local")
    ? config.model_providers["copilot-local"] : undefined;
  if (!table(provider)) {
    results.push(diagnostic("provider-table", false, "Add the root [model_providers.copilot-local] table from README Windows setup."));
    return results;
  }
  for (const [field, expected] of [
    ["base_url", `http://127.0.0.1:${port}/v1`],
    ["wire_api", "responses"],
    ["env_key", keyEnvironmentVariable],
    ["requires_openai_auth", false],
    ["supports_websockets", false],
  ]) {
    results.push(diagnostic(field, provider[field] === expected,
      `Set model_providers.copilot-local.${field} = ${JSON.stringify(expected)}.`));
  }
  const overrides = ["experimental_bearer_token", "api_key"].some(field => Object.hasOwn(provider, field)) ||
    ["http_headers", "env_http_headers"].some(field => Object.hasOwn(provider, field) &&
      (!table(provider[field]) || Object.keys(provider[field]).some(header => /^(authorization|host|origin)$/i.test(header))));
  results.push(diagnostic("auth-overrides", !overrides,
    "Provider must not override bearer authentication, Authorization, Host, or Origin headers."));
  return results;
}
