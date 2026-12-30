param([int]$RestartId=0,[string]$SessionFile)
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Windows.Forms
$base=Join-Path $env:LOCALAPPDATA 'CodexMonitor'
$state=Join-Path $base 'launch-status.txt'
function Report([string]$s){Set-Content -LiteralPath $state -Value "$([datetime]::Now) $s" -Encoding UTF8}
try {
 $config=Get-Content -LiteralPath "$PSScriptRoot\bin\bridge-settings.json" -Raw -Encoding UTF8 | ConvertFrom-Json
 $app=$config.desktopExecutable
 $bridge=Join-Path $PSScriptRoot 'bin\bridge-cli.exe'
 if(!(Test-Path $app) -or !(Test-Path $bridge) -or !(Test-Path $config.realCodexPath)){throw '应用路径已变，请重新配置桥接。'}
 if($RestartId){
  $old=Get-Process -Id $RestartId -ErrorAction SilentlyContinue
  if($old -and $old.Path -ne $app){throw '当前窗口与预期不符。'}
  Report 'Waiting for reply'
  $end=[datetime]::Now.AddMinutes(5)
  do{
   Start-Sleep -Milliseconds 800
   $event=Get-Content -LiteralPath $SessionFile -Tail 18 -Encoding UTF8 | Where-Object {$_ -match '^\{.{0,110}"type":"event_msg","payload":\{"type":"(task_complete|task_started|turn_aborted)"'} | Select-Object -Last 1
   if([datetime]::Now -gt $end){throw '等待回复结束超时，未退出客户端。'}
  }until($event -match '"type":"task_complete"')
  Start-Sleep -Seconds 2
  if($old -and !$old.HasExited){
   Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public static class DesktopFocus{[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();}'
   $shell=New-Object -ComObject WScript.Shell
   $null=$shell.AppActivate($RestartId)
   Start-Sleep -Milliseconds 450
   $old.Refresh()
   if($old.MainWindowHandle -ne [IntPtr]::Zero -and [DesktopFocus]::GetForegroundWindow() -eq $old.MainWindowHandle){
    $shell.SendKeys('^q')
   }else{$null=$old.CloseMainWindow()}
   if(!$old.WaitForExit(20000)){throw '请从托盘退出 ChatGPT，再双击桌面“ChatGPT 桥接版”。'}
   Start-Sleep -Seconds 2
  }
 }
 if(Get-Process ChatGPT -ErrorAction SilentlyContinue | Where-Object {$_.Path -eq $app}){throw '请先完全退出 ChatGPT，再打开桥接版。'}
 $env:CODEX_CLI_PATH=$bridge
 $env:CODEX_MONITOR_BRIDGE_DIR=$base
 Report 'Starting desktop'
 Start-Process -FilePath $app -WorkingDirectory (Split-Path $app) -WindowStyle Normal
 Start-Process -FilePath (Join-Path ([Environment]::GetFolderPath('Desktop')) 'Codex Monitor.exe') -WindowStyle Normal
 for($i=0;$i -lt 60;$i++){
  Start-Sleep -Seconds 1
  if(Test-Path "$base\endpoint.json"){
   $ep=Get-Content "$base\endpoint.json" -Raw | ConvertFrom-Json
   if((Get-Process -Id $ep.pid -ErrorAction SilentlyContinue).ProcessName -eq 'node' -and [IO.Directory]::GetFiles('\\.\pipe\').Contains('\\.\pipe\'+$ep.name)){Report 'Bridge running';exit}
  }
 }
 throw '未检测到桌面桥接连接，请查看悬浮窗。'
}catch{Report $_.Exception.Message;[void][Windows.Forms.MessageBox]::Show($_.Exception.Message,'Codex Monitor')}
