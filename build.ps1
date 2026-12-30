param([switch]$Test)
$ErrorActionPreference='Stop'
Push-Location $PSScriptRoot
try {
 $fx="$env:windir\Microsoft.NET\Framework64\v4.0.30319"
 $refs=@("/r:$fx\WPF\PresentationFramework.dll","/r:$fx\WPF\PresentationCore.dll","/r:$fx\WPF\WindowsBase.dll","/r:System.Xaml.dll","/r:System.Windows.Forms.dll","/r:System.Drawing.dll","/r:System.Web.Extensions.dll")
 & "$fx\csc.exe" /nologo /platform:x64 /target:winexe /optimize+ /codepage:65001 @refs /win32icon:CodexMonitor.ico /resource:CodexMonitor.ico,Monitor.ico "/out:Codex Monitor.exe" Monitor.cs
 if($LASTEXITCODE){throw 'Monitor build failed'}
 if($Test){
  & "$fx\csc.exe" /nologo /platform:x64 /target:exe /codepage:65001 @refs /out:IntegratedProbe.exe IntegratedProbe.cs
  if($LASTEXITCODE){throw 'Probe build failed'}
  Push-Location bridge
  try {
   node --test --test-concurrency=1 'test/*.test.mjs'
   if($LASTEXITCODE){throw 'Tests failed'}
   node test/monitor-manual.mjs
   if($LASTEXITCODE){throw 'Manual compaction test failed'}
  }finally{Pop-Location}
 }
}finally{Pop-Location}
