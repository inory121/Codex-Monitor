param(
    [Parameter(Mandatory = $true)][string]$SocketPath,
    [Parameter(Mandatory = $true)][string]$ThreadId,
    [string]$NodeCommand = 'node',
    [string]$CodexCommand = 'codex'
)
$ErrorActionPreference = 'Stop'
if (-not [System.IO.Path]::IsPathRooted($SocketPath)) {
    throw 'SocketPath must be absolute and belong to the existing desktop app-server.'
}
$nodeBinary = (Get-Command $NodeCommand -ErrorAction Stop).Source
$codexBinary = (Get-Command $CodexCommand -ErrorAction Stop).Source
$oldSocket = [Environment]::GetEnvironmentVariable('COMPACTION_APP_SERVER_SOCKET')
$oldCodex = [Environment]::GetEnvironmentVariable('CODEX_CLI_PATH')
try {
    $env:COMPACTION_APP_SERVER_SOCKET = $SocketPath
    $env:CODEX_CLI_PATH = $codexBinary
    & $nodeBinary (Join-Path $PSScriptRoot 'src/doctor.mjs') --thread-id $ThreadId
    if ($LASTEXITCODE -ne 0) { throw 'Preflight failed. MCP configuration was not changed.' }
    & $codexBinary mcp add context_compact --env "COMPACTION_APP_SERVER_SOCKET=$SocketPath" --env "CODEX_CLI_PATH=$codexBinary" -- $nodeBinary (Join-Path $PSScriptRoot 'src/server.mjs')
    if ($LASTEXITCODE -ne 0) { throw 'Codex MCP registration failed.' }
    Write-Output 'Registered context_compact. Reload MCP or restart the client when its current work has finished.'
} finally {
    [Environment]::SetEnvironmentVariable('COMPACTION_APP_SERVER_SOCKET', $oldSocket)
    [Environment]::SetEnvironmentVariable('CODEX_CLI_PATH', $oldCodex)
}
