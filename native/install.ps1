param([Parameter(Mandatory)][ValidatePattern('^[a-p]{32}$')][string]$ExtensionId)
$ErrorActionPreference = 'Stop'
$dir = Join-Path $env:LOCALAPPDATA 'WAASVideo'
New-Item -ItemType Directory -Force $dir | Out-Null
$python = (Get-Command python.exe).Source
$node = Split-Path (Get-Command node.exe).Source
$ffmpeg = Split-Path (Get-Command ffmpeg.exe).Source
& $python -I -m yt_dlp --version
if ($LASTEXITCODE) { throw 'Falta yt-dlp en Python' }
Copy-Item -LiteralPath "$PSScriptRoot\video.py" -Destination $dir -Force
@"
@echo off
set "PATH=$node;$ffmpeg;%PATH%"
"$python" -I -B "%~dp0video.py"
"@ | Set-Content "$dir\video.cmd" -Encoding ASCII
$manifest = "$dir\host.json"
$config = @{
    name = 'local.waas.video'
    description = 'WAAS video import'
    path = "$dir\video.cmd"
    type = 'stdio'
    allowed_origins = @("chrome-extension://$ExtensionId/")
}
[IO.File]::WriteAllText($manifest, ($config | ConvertTo-Json), [Text.UTF8Encoding]::new($false))
$key = 'HKCU:\Software\Google\Chrome\NativeMessagingHosts\local.waas.video'
New-Item -Path $key -Force | Out-Null
Set-Item -Path $key -Value $manifest
