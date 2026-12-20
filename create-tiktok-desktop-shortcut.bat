@echo off
setlocal
cd /d "%~dp0"
set "TARGET=%~dp0run-tiktok-publisher.bat"
set "SHORTCUT_NAME=Love Coated Nail - TikTok Publisher.lnk"
powershell -NoProfile -ExecutionPolicy Bypass -Command "$desktop=[Environment]::GetFolderPath('Desktop'); $w=New-Object -ComObject WScript.Shell; $s=$w.CreateShortcut((Join-Path $desktop '%SHORTCUT_NAME%')); $s.TargetPath=$env:ComSpec; $s.Arguments='/c ""%TARGET%""'; $s.WorkingDirectory='%~dp0'; $s.Description='Upload a video to TikTok for manual review. Does not click Post.'; $s.IconLocation='%SystemRoot%\System32\imageres.dll, -102'; $s.Save()"
if errorlevel 1 (
  echo Could not create the desktop shortcut.
  pause
  exit /b 1
)
echo.
echo Desktop shortcut created:
echo Love Coated Nail - TikTok Publisher
echo You can now double-click it to run TikTok Publisher without opening VS Code.
pause
