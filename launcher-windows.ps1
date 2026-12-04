param(
    [ValidateSet('CheckDesktop', 'InspectProxy', 'StartProxy', 'WaitProxy', 'StartCodex', 'StopProxy')]
    [string]$Action,
    [ValidateRange(1024, 65535)][int]$Port = 17688,
    [string]$NodePath,
    [int]$StartedProcessId,
    [string]$StartedAt,
    [int]$ExpectedProcessId,
    [string]$ExpectedStartedAt
)

function Test-ProxyPath {
    param([string]$Actual, [string]$Expected)
    if (!$Actual -or !$Expected -or ![IO.Path]::IsPathRooted($Actual) -or ![IO.Path]::IsPathRooted($Expected)) { return $false }
    return [string]::Equals([IO.Path]::GetFullPath($Actual), [IO.Path]::GetFullPath($Expected), [StringComparison]::OrdinalIgnoreCase)
}

function Split-ProxyCommandLine {
    param([string]$CommandLine)
    if (!('CopilotProxy.NativeArguments' -as [type])) {
        Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
namespace CopilotProxy {
    public static class NativeArguments {
        [DllImport("shell32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern IntPtr CommandLineToArgvW(string commandLine, out int count);
        [DllImport("kernel32.dll")]
        private static extern IntPtr LocalFree(IntPtr pointer);
        public static string[] Split(string commandLine) {
            int count;
            IntPtr pointer = CommandLineToArgvW(commandLine, out count);
            if (pointer == IntPtr.Zero) throw new Win32Exception();
            try {
                string[] result = new string[count];
                for (int i = 0; i < count; i++)
                    result[i] = Marshal.PtrToStringUni(Marshal.ReadIntPtr(pointer, i * IntPtr.Size));
                return result;
            } finally { LocalFree(pointer); }
        }
    }
}
'@ -ErrorAction Stop
    }
    return [CopilotProxy.NativeArguments]::Split($CommandLine)
}

function Get-ProxyProcessIdentity {
    param([int]$ProcessId, [int]$ProxyPort, [string]$Executable)
    try {
        $process = Get-CimInstance Win32_Process -Filter "ProcessId = $ProcessId" -ErrorAction Stop
        if (!$process -or !(Test-ProxyPath $process.ExecutablePath $Executable) -or !$process.CommandLine) { return $null }
        $arguments = @(Split-ProxyCommandLine $process.CommandLine)
        if ($arguments.Count -ne 4 -or !(Test-ProxyPath $arguments[0] $Executable) -or
            !(Test-ProxyPath $arguments[1] (Join-Path $PSScriptRoot 'server.mjs')) -or
            $arguments[2] -cne '--port' -or $arguments[3] -cne [string]$ProxyPort) { return $null }
        $owner = Invoke-CimMethod -InputObject $process -MethodName GetOwnerSid -ErrorAction Stop
        if ($owner.ReturnValue -ne 0 -or $owner.Sid -ne [Security.Principal.WindowsIdentity]::GetCurrent().User.Value) { return $null }
        if (!$process.CreationDate) { return $null }
        $target = Get-Process -Id $ProcessId -ErrorAction Stop
        $ticks = $target.StartTime.ToUniversalTime().Ticks
        # WMI timestamps have microsecond precision; Process.StartTime has 100ns precision.
        if (!(Test-ProxyPath $target.Path $Executable) -or
            [Math]::Abs($ticks - $process.CreationDate.ToUniversalTime().Ticks) -ge 10) { return $null }
        return @{
            pid = [int]$process.ProcessId
            started = $ticks.ToString([Globalization.CultureInfo]::InvariantCulture)
        }
    } catch {
        return $null
    }
}

function Get-CopilotProxySnapshot {
    param([int]$ProxyPort, [string]$Executable)
    $listeners = @(Get-NetTCPConnection -State Listen -ErrorAction Stop | Where-Object LocalPort -eq $ProxyPort)
    if (!$listeners.Count) { return @{ state = 'absent' } }
    $owners = @($listeners | Select-Object -ExpandProperty OwningProcess -Unique)
    if ($owners.Count -ne 1 -or @($listeners | Where-Object LocalAddress -ne '127.0.0.1').Count) {
        return @{ state = 'unknown' }
    }
    $identity = Get-ProxyProcessIdentity -ProcessId $owners[0] -ProxyPort $ProxyPort -Executable $Executable
    if (!$identity) { return @{ state = 'unknown' } }
    return @{ state = 'owned'; identity = $identity }
}

function Stop-CopilotProxy {
    param([int]$ProxyPort, [string]$Executable, [int]$ProcessId, [string]$ProcessStartedAt)
    $snapshot = Get-CopilotProxySnapshot -ProxyPort $ProxyPort -Executable $Executable
    if ($snapshot.state -ne 'owned') { throw 'PROXY_IDENTITY' }
    if ($snapshot.identity.pid -ne $ProcessId -or $snapshot.identity.started -cne $ProcessStartedAt) { throw 'PROXY_CHANGED' }
    $target = Get-Process -Id $ProcessId -ErrorAction Stop
    if (!(Test-ProxyPath $target.Path $Executable) -or
        $target.StartTime.ToUniversalTime().Ticks.ToString([Globalization.CultureInfo]::InvariantCulture) -cne $ProcessStartedAt) { throw 'PROXY_CHANGED' }
    Stop-Process -Id $ProcessId -ErrorAction Stop
    if (!$target.WaitForExit(5000)) { throw 'STOP_FAILED' }
}

function Get-LauncherProxyHeaders {
    $state = Join-Path $env:LOCALAPPDATA 'CopilotCodexProxy\state'
    try {
        $key = [IO.File]::ReadAllText((Join-Path $state 'local-api-key')).Trim()
        if ($key -cnotmatch '^[a-f0-9]{64}$') { throw 'LOCAL_KEY_INVALID' }
    } catch { throw 'LOCAL_KEY_INVALID' }
    return @{ Authorization = "Bearer $key" }
}

function Wait-LauncherProxy {
    param([int]$ProxyPort, [string]$Executable, [int]$TerminalId, [string]$TerminalStartedAt)
    . (Join-Path $PSScriptRoot 'wait-proxy.ps1')
    $parameters = @{ Headers = (Get-LauncherProxyHeaders); Port = $ProxyPort }
    if ($TerminalId) {
        try {
            $terminal = Get-Process -Id $TerminalId -ErrorAction Stop
            if ($terminal.StartTime.ToUniversalTime().Ticks.ToString([Globalization.CultureInfo]::InvariantCulture) -cne $TerminalStartedAt) { throw 'PROXY_EXITED' }
            $parameters.ProxyProcess = $terminal
        } catch { throw 'PROXY_EXITED' }
    }
    try {
        $null = Wait-CopilotProxy @parameters
    } catch {
        $status = $_.Exception.StatusCode
        if ($_.Exception.Response) { $status = $_.Exception.Response.StatusCode }
        if ([int]$status -eq 401 -or [int]$status -eq 403) { throw 'PROXY_AUTH' }
        if ($_.Exception.Message -eq 'Proxy terminal exited before becoming ready.') { throw 'PROXY_EXITED' }
        throw 'PROXY_NOT_READY'
    }
    $snapshot = Get-CopilotProxySnapshot -ProxyPort $ProxyPort -Executable $Executable
    if ($snapshot.state -ne 'owned') { throw 'PROXY_IDENTITY' }
    return $snapshot
}

function Invoke-LauncherWindowsAction {
    . (Join-Path $PSScriptRoot 'codex-desktop.ps1')
    switch ($Action) {
        'CheckDesktop' {
            try { $app = Get-CodexDesktopExecutable } catch {
                if ($_.Exception.Message -eq 'Codex Desktop is not installed for this Windows user.') { throw 'DESKTOP_MISSING' }
                throw 'DESKTOP_INVALID'
            }
            return @{ running = (Test-CodexDesktopRunning -Executable $app) }
        }
        'InspectProxy' { return Get-CopilotProxySnapshot -ProxyPort $Port -Executable $NodePath }
        'StartProxy' {
            $shell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
            $script = Join-Path $PSScriptRoot 'start-proxy.ps1'
            $arguments = @('-NoLogo', '-NoProfile', '-File', "`"$script`"", '-Port', [string]$Port, '-NodePath', "`"$NodePath`"")
            $terminal = Start-Process -FilePath $shell -ArgumentList $arguments -WorkingDirectory $PSScriptRoot -WindowStyle Normal -PassThru -ErrorAction Stop
            return @{ pid = $terminal.Id; started = $terminal.StartTime.ToUniversalTime().Ticks.ToString([Globalization.CultureInfo]::InvariantCulture) }
        }
        'WaitProxy' { return Wait-LauncherProxy -ProxyPort $Port -Executable $NodePath -TerminalId $StartedProcessId -TerminalStartedAt $StartedAt }
        'StartCodex' {
            try { $app = Get-CodexDesktopExecutable } catch {
                if ($_.Exception.Message -eq 'Codex Desktop is not installed for this Windows user.') { throw 'DESKTOP_MISSING' }
                throw 'DESKTOP_INVALID'
            }
            if (Test-CodexDesktopRunning -Executable $app) { throw 'DESKTOP_RUNNING' }
            & (Join-Path $PSScriptRoot 'start-codex.ps1') -Port $Port
            return $null
        }
        'StopProxy' {
            Stop-CopilotProxy -ProxyPort $Port -Executable $NodePath -ProcessId $ExpectedProcessId -ProcessStartedAt $ExpectedStartedAt
            return $null
        }
    }
    throw 'WINDOWS_ACTION_FAILED'
}

if ($MyInvocation.InvocationName -ne '.') {
    $ErrorActionPreference = 'Stop'
    $ProgressPreference = 'SilentlyContinue'
    [Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
    try {
        $value = Invoke-LauncherWindowsAction
        @{ ok = $true; value = $value } | ConvertTo-Json -Compress -Depth 6
    } catch {
        $known = @('DESKTOP_MISSING', 'DESKTOP_INVALID', 'DESKTOP_RUNNING', 'LOCAL_KEY_INVALID', 'PROXY_AUTH', 'PROXY_EXITED', 'PROXY_NOT_READY', 'PROXY_IDENTITY', 'PROXY_CHANGED', 'STOP_FAILED')
        $code = 'WINDOWS_ACTION_FAILED'
        if ($known -contains $_.Exception.Message) { $code = $_.Exception.Message }
        @{ ok = $false; code = $code } | ConvertTo-Json -Compress
        exit 1
    }
}
