$ErrorActionPreference = 'Stop'
$appRoot = [IO.Path]::GetFullPath($PSScriptRoot)
$nodePath = Join-Path $appRoot 'runtime\node.exe'
if (-not (Test-Path -LiteralPath $nodePath)) {
    $node = Get-Command node.exe -ErrorAction SilentlyContinue
    if (-not $node) { throw 'Node.js غير موجود. أعد فك ضغط الحزمة كاملة أو ثبّت Node.js 22.5 أو أحدث.' }
    $nodePath = $node.Source
}

$url = 'http://127.0.0.1:4173/api/health'
$ready = $false
try {
    $response = Invoke-WebRequest -Uri $url -TimeoutSec 1 -UseBasicParsing
    $ready = $response.StatusCode -eq 200
} catch { }

if (-not $ready) {
    Start-Process -FilePath $nodePath -ArgumentList 'server.js' -WorkingDirectory $appRoot -WindowStyle Hidden
    for ($attempt = 0; $attempt -lt 30; $attempt++) {
        Start-Sleep -Milliseconds 250
        try {
            $response = Invoke-WebRequest -Uri $url -TimeoutSec 1 -UseBasicParsing
            if ($response.StatusCode -eq 200) { $ready = $true; break }
        } catch { }
    }
}

if (-not $ready) { throw 'تعذر بدء الخادم. أغلق أي نسخة أخرى تستخدم المنفذ 4173 ثم أعد المحاولة.' }
$appUrl = 'http://127.0.0.1:4173/'
$programFilesX86 = [Environment]::GetEnvironmentVariable('ProgramFiles(x86)')
$edgeCandidates = @()
if ($programFilesX86) { $edgeCandidates += Join-Path $programFilesX86 'Microsoft\Edge\Application\msedge.exe' }
if ($env:ProgramFiles) { $edgeCandidates += Join-Path $env:ProgramFiles 'Microsoft\Edge\Application\msedge.exe' }
$edgeCandidates += Join-Path $env:LOCALAPPDATA 'Microsoft\Edge\Application\msedge.exe'
$edgePath = $edgeCandidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
if ($edgePath) {
    $edgeProfile = Join-Path $env:LOCALAPPDATA 'Jassar Pharmacy Edge'
    New-Item -ItemType Directory -Path $edgeProfile -Force | Out-Null
    Start-Process -FilePath $edgePath -ArgumentList @('--app=' + $appUrl, '--no-first-run', '--user-data-dir="' + $edgeProfile + '"')
} else {
    Start-Process $appUrl
}
