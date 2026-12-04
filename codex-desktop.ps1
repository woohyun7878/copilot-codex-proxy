function Get-CodexDesktopExecutable {
    $package = Get-AppxPackage 'OpenAI.Codex' | Select-Object -First 1
    if (!$package) { throw 'Codex Desktop is not installed for this Windows user.' }
    $manifest = Get-AppxPackageManifest -Package $package.PackageFullName
    $application = $manifest.Package.Applications.Application | Where-Object Id -eq 'App' | Select-Object -First 1
    if (!$application) { throw 'Codex Desktop entry point could not be located.' }
    $app = Join-Path $package.InstallLocation ($application.Executable -replace '/', '\')
    if (!(Test-Path -LiteralPath $app -PathType Leaf)) { throw 'Codex Desktop executable could not be located.' }
    return $app
}

function Test-CodexDesktopRunning {
    param([Parameter(Mandatory = $true)][string]$Executable)
    return [bool](Get-Process -ErrorAction SilentlyContinue | Where-Object Path -eq $Executable)
}
