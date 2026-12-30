param(
    [string]$RealCodexPath,
    [string]$NodePath,
    [string]$DesktopExecutable,
    [string]$CompilerPath = 'C:/Windows/Microsoft.NET/Framework64/v4.0.30319/csc.exe'
)
$ErrorActionPreference = 'Stop'
if (-not $RealCodexPath) {
    $RealCodexPath = (Get-Process -Name codex -ErrorAction SilentlyContinue |
        ForEach-Object { $_.Path } | Where-Object { $_ -match '[\\/]OpenAI[\\/]Codex[\\/]bin[\\/]' } | Select-Object -First 1)
    if (-not $RealCodexPath) { $RealCodexPath = (Get-Command codex.exe -ErrorAction Stop).Source }
}
if (-not $NodePath) { $NodePath = (Get-Command node.exe -ErrorAction Stop).Source }
if (-not $DesktopExecutable) {
    $DesktopExecutable = Get-Process -Name ChatGPT -ErrorAction SilentlyContinue |
        ForEach-Object { $_.Path } | Where-Object { $_ -match 'OpenAI\.Codex_' } | Select-Object -First 1
}
foreach ($entry in @($RealCodexPath, $NodePath, $CompilerPath)) {
    if (-not $entry -or -not (Test-Path -LiteralPath $entry -PathType Leaf)) { throw 'Real Codex, Node and C# compiler paths must point to existing files.' }
}
if ($DesktopExecutable -and -not (Test-Path -LiteralPath $DesktopExecutable -PathType Leaf)) { throw 'DesktopExecutable does not exist.' }
$binPath = Join-Path $PSScriptRoot 'bin'
New-Item -ItemType Directory -Path $binPath -Force | Out-Null
$launcherPath = Join-Path $binPath 'bridge-cli.exe'
if ([IO.Path]::GetFullPath($RealCodexPath) -eq [IO.Path]::GetFullPath($launcherPath)) { throw 'RealCodexPath cannot refer to this wrapper.' }
& $CompilerPath /nologo /target:exe /optimize+ "/out:$launcherPath" /reference:System.Web.Extensions.dll (Join-Path $PSScriptRoot 'launcher/BridgeCli.cs')
if ($LASTEXITCODE -ne 0) { throw 'Launcher compilation failed.' }
$settings = [ordered]@{
    nodePath = [IO.Path]::GetFullPath($NodePath)
    realCodexPath = [IO.Path]::GetFullPath($RealCodexPath)
    hostScript = Join-Path $PSScriptRoot 'src/bridge-host.mjs'
    desktopExecutable = $DesktopExecutable
}
$settings | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $binPath 'bridge-settings.json') -Encoding utf8
& $launcherPath --version
if ($LASTEXITCODE -ne 0) { throw 'CLI passthrough check failed.' }
Write-Output "Prepared bridge launcher: $launcherPath"
Write-Output 'Desktop processes and persistent Codex configuration were not changed.'
