param(
    [ValidateRange(1024, 65535)][int]$Port = 17688,
    [string]$NodePath = 'node'
)
$ErrorActionPreference = 'Stop'
$node = (Get-Command $NodePath -CommandType Application -ErrorAction Stop).Source
& $node (Join-Path $PSScriptRoot 'server.mjs') --port $Port
exit $LASTEXITCODE
