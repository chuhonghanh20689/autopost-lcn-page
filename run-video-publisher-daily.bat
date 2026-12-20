@echo off
setlocal
cd /d "%~dp0"
if not exist logs mkdir logs
for /f %%i in ('powershell -NoProfile -Command "Get-Date -Format yyyy-MM-dd_HH-mm-ss"') do set RUNSTAMP=%%i

echo =====================================================
echo   LOVE COATED NAIL - UNIFIED VIDEO PUBLISHER
echo =====================================================
echo.
echo TikTok + Facebook + YouTube + Pinterest will run in ONE pipeline.
echo TikTok is invoked once by video-publisher/publish.ts and uses its own 12-hour schedule tracker.
echo Make sure the intended AdsPower TikTok profile with US proxy is already open.
echo.
call npm run videos:publish > "logs\video-publisher-%RUNSTAMP%.log" 2>&1
set PUBLISH_EXIT=%ERRORLEVEL%
type "logs\video-publisher-%RUNSTAMP%.log"
echo.
if not "%PUBLISH_EXIT%"=="0" (
  echo Unified publisher exited with code %PUBLISH_EXIT%. Check the log before retrying.
) else (
  echo Unified publisher finished. Check data\tiktok-tracker.json and data\posting-tracker.json.
)
exit /b %PUBLISH_EXIT%
