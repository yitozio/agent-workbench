param([switch]$Restart, [switch]$DetachedLauncher)

$ErrorActionPreference = 'Stop'
$project = (Resolve-Path -LiteralPath $PSScriptRoot).Path
# Data and settings live in the data home, as in workbench/home.py:
# $env:AGENT_WORKBENCH_HOME, else %USERPROFILE%\AgentWorkbench.
if ($env:AGENT_WORKBENCH_HOME -and $env:AGENT_WORKBENCH_HOME.Trim()) {
    $dataHome = $env:AGENT_WORKBENCH_HOME.Trim()
} else {
    $dataHome = Join-Path $env:USERPROFILE 'AgentWorkbench'
}
# Same port as web/launcher.py: 28766 unless config.json sets "port". Before the first
# migration the data home has no config.json yet, so the older one is used: the previous
# default data home (%LOCALAPPDATA%\AgentWorkbench), else this folder.
$port = 28766
$configPath = Join-Path $dataHome 'config.json'
if (-not (Test-Path -LiteralPath $configPath)) {
    foreach ($legacyConfig in @((Join-Path $env:LOCALAPPDATA 'AgentWorkbench\config.json'), (Join-Path $project 'config.json'))) {
        if (Test-Path -LiteralPath $legacyConfig) { $configPath = $legacyConfig; break }
    }
}
if (Test-Path -LiteralPath $configPath) {
    $settings = Get-Content -LiteralPath $configPath -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($null -ne $settings.port) { $port = [int]$settings.port }
}
$base = "http://127.0.0.1:$port"
$sha = [Security.Cryptography.SHA256]::Create()
try {
    $bytes = [Text.Encoding]::UTF8.GetBytes($project.ToLowerInvariant())
    $expected = ([BitConverter]::ToString($sha.ComputeHash($bytes))).Replace('-', '').ToLowerInvariant()
} finally {
    $sha.Dispose()
}

function Get-WorkbenchRuntime {
    try { Invoke-RestMethod "$base/api/runtime" -TimeoutSec 2 } catch { $null }
}

$runtime = Get-WorkbenchRuntime
if ($runtime -and $runtime.launcher_id -ne $expected) {
    throw "Port $port is used by a workbench started from another folder. Close it first, or set a different `"port`" in $configPath."
}
if ($Restart -and $runtime) {
    $restartCommand = [uri]::EscapeDataString(("$PSCommandPath -Restart"))
    Invoke-RestMethod "$base/api/exit?restart_pid=$PID&restart_command=$restartCommand" -Method Post -TimeoutSec 5 | Out-Null
    $deadline = (Get-Date).AddSeconds(20)
    do {
        Start-Sleep -Milliseconds 250
        $runtime = Get-WorkbenchRuntime
    } while ($runtime -and (Get-Date) -lt $deadline)
    if ($runtime) { throw 'The running workbench did not exit.' }
}

# Start the official Windows launcher outside the calling shell's process tree.
if ($DetachedLauncher) {
    # The caller is already a detached WMI helper. Launch the existing venv
    # directly with its inherited data home, avoiding a nested WMI/WScript launch.
    $env:AGENT_WORKBENCH_HOME = $dataHome
    $env:PYTHONIOENCODING = 'utf-8'
    $dataDir = Join-Path $dataHome 'data'
    $python = Join-Path $project '.venv\Scripts\python.exe'
    $started = Start-Process -FilePath $python -ArgumentList '-m', 'web.launcher' -WorkingDirectory $project -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $dataDir 'restart-server.stdout.log') -RedirectStandardError (Join-Path $dataDir 'restart-server.stderr.log')
    $started = @{ ProcessId = $started.Id }
} else {
    $hostPath = Join-Path $env:SystemRoot 'System32\wscript.exe'
    $entry = Join-Path $project 'start-hidden.wsf'
    $startup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }
    $started = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
        # Processes created through WMI do not inherit this shell's environment: pass the data home.
        CommandLine = ('"{0}" //nologo "{1}" "{2}"' -f $hostPath, $entry, $dataHome)
        CurrentDirectory = $project
        ProcessStartupInformation = $startup
    }
    if ($started.ReturnValue -ne 0) {
        throw "Could not launch wscript.exe (Win32_Process.Create returned $($started.ReturnValue))."
    }
}
$deadline = (Get-Date).AddSeconds(60)
do {
    $runtime = Get-WorkbenchRuntime
    if ($runtime) {
        if ($runtime.launcher_id -ne $expected) { throw "An unexpected service is answering on port $port." }
        Write-Output "Workbench ready at $base/ (launcher process $($started.ProcessId))."
        return
    }
    Start-Sleep -Milliseconds 500
} while ((Get-Date) -lt $deadline)
throw "Workbench did not become ready. See $(Join-Path $dataHome 'data\launcher.log')."
