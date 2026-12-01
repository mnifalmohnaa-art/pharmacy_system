$ErrorActionPreference = 'Stop'
$sourceRoot = [IO.Path]::GetFullPath($PSScriptRoot)
$targetRoot = Join-Path $env:LOCALAPPDATA 'Programs\Jassar Pharmacy'
if (-not (Test-Path -LiteralPath (Join-Path $sourceRoot 'runtime\node.exe'))) {
    throw 'ملف تشغيل النظام غير موجود. أعد فك ضغط الحزمة كاملة.'
}
New-Item -ItemType Directory -Path $targetRoot -Force | Out-Null
Get-ChildItem -LiteralPath $sourceRoot -Force | Where-Object { $_.Name -ne 'data' } | ForEach-Object {
    Copy-Item -LiteralPath $_.FullName -Destination $targetRoot -Recurse -Force
}

$desktopPath = [Environment]::GetFolderPath('Desktop')
$shortcutPath = Join-Path $desktopPath 'صيدلية جسار للأدوية.lnk'
$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($shortcutPath)
$shortcut.TargetPath = Join-Path $targetRoot 'start.bat'
$shortcut.WorkingDirectory = $targetRoot
$shortcut.Save()

Write-Output "تم التثبيت في: $targetRoot"
Write-Output "تم إنشاء اختصار سطح المكتب: $shortcutPath"
& (Join-Path $targetRoot 'start.ps1')
