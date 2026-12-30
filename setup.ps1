$ErrorActionPreference='Stop'
$desktop=[Environment]::GetFolderPath('Desktop')
$app=Get-Process ChatGPT -ErrorAction SilentlyContinue | Where-Object {$_.Path -match 'OpenAI\.Codex_'} | Select-Object -First 1 -ExpandProperty Path
if(!$app){throw 'Open Codex desktop first.'}
$cli=Join-Path (Split-Path $app) 'resources\codex.exe'
& "$PSScriptRoot\bridge\prepare-bridge.ps1" -RealCodexPath $cli -DesktopExecutable $app
if(Get-Process 'Codex Monitor' -ErrorAction SilentlyContinue){throw 'Exit Codex Monitor and run setup again.'}
$target=Join-Path $desktop 'Codex Monitor.exe'
if(Test-Path $target){Copy-Item $target "$target.bak" -Force}
Copy-Item "$PSScriptRoot\Codex Monitor.exe" $target -Force
New-Item -ItemType Directory -Force "$env:LOCALAPPDATA\CodexMonitor" | Out-Null
$link=(New-Object -ComObject WScript.Shell).CreateShortcut("$desktop\ChatGPT 桥接版.lnk")
$link.TargetPath="$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
$link.Arguments='-NoProfile -WindowStyle Hidden -File "'+$PSScriptRoot+'\bridge\StartMonitor.ps1"'
$link.WorkingDirectory="$PSScriptRoot\bridge"
$link.IconLocation=$app+',0'
$link.Save()
Write-Host 'Exit ChatGPT completely and start it with the new desktop shortcut.'
