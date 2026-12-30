$ErrorActionPreference = 'Stop'
$settingsPath = Join-Path $PSScriptRoot 'bin/bridge-settings.json'
if (-not (Test-Path -LiteralPath $settingsPath)) { throw 'Local desktop path settings are missing.' }
$settings = Get-Content -LiteralPath $settingsPath -Raw | ConvertFrom-Json
$desktopPath = $settings.desktopExecutable
if (-not $desktopPath -or -not (Test-Path -LiteralPath $desktopPath -PathType Leaf)) { throw 'Desktop executable path is invalid.' }
if (Get-Process -Name ChatGPT -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $desktopPath }) {
    throw 'Exit Codex normally first. This script will not stop the running app.'
}
$names = @('CODEX_CLI_PATH', 'COMPACTION_REAL_CODEX', 'COMPACTION_NODE_PATH', 'COMPACTION_BRIDGE_PIPE', 'COMPACTION_BRIDGE_TOKEN', 'COMPACTION_BRIDGE_DIAGNOSTICS_DIR')
$previous = @{}
try {
    foreach ($name in $names) {
        $previous[$name] = [Environment]::GetEnvironmentVariable($name)
        [Environment]::SetEnvironmentVariable($name, $null)
    }
    # This is the interactive desktop app, which the user needs to see.
    Start-Process -FilePath $desktopPath -WindowStyle Normal | Out-Null
} finally {
    foreach ($name in $names) { [Environment]::SetEnvironmentVariable($name, $previous[$name]) }
}
Write-Output 'Started desktop without bridge overrides for this process.'
