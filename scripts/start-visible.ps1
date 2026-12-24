# Start the service in a VISIBLE window.
# Closing the window stops the service. Output is also appended to data\server-console.log.
# Usage (from the project root):
#   Start-Process powershell -ArgumentList '-NoExit','-NoProfile','-ExecutionPolicy','Bypass','-File','scripts\start-visible.ps1'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root
$port = if ($env:SERVER_PORT) { $env:SERVER_PORT } else { '41888' }
$host.UI.RawUI.WindowTitle = "emotion-center $port"
# Console + log file both use UTF-8 so Chinese log lines stay readable
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8
$PSDefaultParameterValues['Out-File:Encoding'] = 'utf8'
Write-Host "[start] cwd=$root port=$port" -ForegroundColor Cyan
$log = Join-Path $root 'data\server-console.log'
# 边显示边落盘：Tee-Object 在 PowerShell 5 下写 UTF-16，中文日志会变乱码，这里显式按 UTF-8 追加
node src/server/index.js 2>&1 | ForEach-Object {
    Write-Host $_
    $_ | Out-File -FilePath $log -Append -Encoding utf8
}
