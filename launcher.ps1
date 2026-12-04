param(
    [ValidateRange(1024, 65535)][int]$Port = 17688,
    [switch]$Check
)
$ErrorActionPreference = 'Stop'
try {
    $node = (Get-Command node -CommandType Application -ErrorAction Stop).Source
    $arguments = @((Join-Path $PSScriptRoot 'launcher.mjs'), '--port', [string]$Port)
    if ($Check) { $arguments += '--check' }
    & $node @arguments
    exit $LASTEXITCODE
} catch {
    Write-Host '[FAIL] Could not run the terminal launcher. Install Node.js 22.17+ and check this installation.'
    exit 1
}
