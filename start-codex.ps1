param([ValidateRange(1024, 65535)][int]$Port = 17688)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'wait-proxy.ps1')
. (Join-Path $PSScriptRoot 'codex-desktop.ps1')
$state = Join-Path $env:LOCALAPPDATA 'CopilotCodexProxy\state'
$env:CODEX_COPILOT_PROXY_KEY = [IO.File]::ReadAllText((Join-Path $state 'local-api-key')).Trim()
$headers = @{ Authorization = "Bearer $env:CODEX_COPILOT_PROXY_KEY" }
$null = Wait-CopilotProxy -Headers $headers -Port $Port
$app = Get-CodexDesktopExecutable
if (Test-CodexDesktopRunning -Executable $app) {
    throw 'Fully quit Codex Desktop before running this launcher so it can inherit the local proxy key.'
}
Start-Process -FilePath $app
