$ErrorActionPreference = 'Stop'
$binPath = Join-Path $PSScriptRoot 'bin'
$settingsPath = Join-Path $binPath 'bridge-settings.json'
$launcherPath = Join-Path $binPath 'bridge-cli.exe'
if (-not (Test-Path -LiteralPath $settingsPath) -or -not (Test-Path -LiteralPath $launcherPath)) { throw 'Run prepare-bridge.ps1 first.' }
$settings = Get-Content -LiteralPath $settingsPath -Raw | ConvertFrom-Json
$desktopPath = $settings.desktopExecutable
if (-not $desktopPath -or -not (Test-Path -LiteralPath $desktopPath -PathType Leaf)) { throw 'Run prepare-bridge.ps1 with -DesktopExecutable pointing to the installed desktop exe.' }
$running = Get-Process -Name ChatGPT -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $desktopPath }
if ($running) { throw 'Codex desktop is still running. Exit it normally, then run this launcher. No process has been stopped.' }
$oldCliPath = [Environment]::GetEnvironmentVariable('CODEX_CLI_PATH')
$oldDiagnostics = [Environment]::GetEnvironmentVariable('COMPACTION_BRIDGE_DIAGNOSTICS_DIR')
try {
    $env:CODEX_CLI_PATH = $launcherPath
    $env:COMPACTION_BRIDGE_DIAGNOSTICS_DIR = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot 'logs'))
    # This is the interactive desktop app, which the user needs to see.
    Start-Process -FilePath $desktopPath -WindowStyle Normal | Out-Null
} finally {
    [Environment]::SetEnvironmentVariable('CODEX_CLI_PATH', $oldCliPath)
    [Environment]::SetEnvironmentVariable('COMPACTION_BRIDGE_DIAGNOSTICS_DIR', $oldDiagnostics)
}
Write-Output 'Started desktop with the bridge CLI override for this process only.'
Write-Output 'To revert, exit desktop and reopen it from its normal shortcut.'
