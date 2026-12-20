@echo off
setlocal
cd /d "%~dp0"
title Love Coated Nail - TikTok Publisher

if not exist "node_modules" (
  echo Dependencies are missing. Please run npm install in this project folder first.
  pause
  exit /b 1
)

echo ================================================
echo   LOVE COATED NAIL - TIKTOK MANUAL PUBLISHER
echo ================================================
echo.
echo First, open AdsPower and manually launch your TikTok profile with its US proxy.
echo Then this tool attaches to that open profile, uploads one video and fills the caption.
echo It will NOT click the final Post button.
echo.
call npm run tiktok:publisher
echo.
echo TikTok Publisher finished.
pause
