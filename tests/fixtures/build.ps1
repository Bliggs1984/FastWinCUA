# Build the test fixture apps in this folder with the stock .NET Framework csc.exe (same toolchain as native/build.ps1).
$ErrorActionPreference = "Stop"
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$csc = "C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
foreach ($name in "late-repaint", "canvas-target") {
  $out = Join-Path $dir "$name.exe"
  $src = Join-Path $dir "$name.cs"
  & $csc /nologo /optimize+ /target:winexe "/out:$out" /r:System.dll /r:System.Drawing.dll /r:System.Windows.Forms.dll $src
  if ($LASTEXITCODE -ne 0) { throw "csc failed ($LASTEXITCODE)" }
  Write-Host "Built $out"
}
