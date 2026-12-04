$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot
$port = if ($env:STUDIO_PORT) { $env:STUDIO_PORT } else { '3721' }
Write-Host "正在启动 NovelAI Studio (本地版) -> http://127.0.0.1:$port" -ForegroundColor Cyan
Start-Process "http://127.0.0.1:$port"
node "$PSScriptRoot\studio\server.mjs"
