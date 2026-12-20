@echo off
setlocal
cd /d "%~dp0"
title Love Coated Nail - TikTok Auto Scheduler

if not exist "node_modules" (
  echo Dependencies are missing. Please run npm install in this project folder first.
  exit /b 1
)

if not exist "data" mkdir data
if not exist "logs" mkdir logs
for /f %%i in ('powershell -NoProfile -Command "Get-Date -Format yyyy-MM-dd_HH-mm-ss"') do set RUNSTAMP=%%i

echo =====================================================
echo   LOVE COATED NAIL - TIKTOK AUTO SCHEDULER
echo =====================================================
echo.
echo This run automatically:
echo   1. Reads data\tiktok-tracker.json
echo   2. Calculates the next slot (previous scheduledFor + 12 hours)
echo   3. Selects Schedule and fills TikTok's date and time fields
echo   4. Submits the schedule and updates the tracker
echo.
echo No Y/N terminal confirmation is used. This performs a REAL TikTok schedule.
echo Open the intended AdsPower TikTok profile with the US proxy before continuing.
echo.
call npm run tiktok:publisher > "logs\tiktok-publisher-%RUNSTAMP%.log" 2>&1
set PUBLISH_EXIT=%ERRORLEVEL%
type "logs\tiktok-publisher-%RUNSTAMP%.log"
echo.
if not "%PUBLISH_EXIT%"=="0" (
  echo TikTok scheduler stopped with code %PUBLISH_EXIT%. Check the log and TikTok before retrying.
) else (
  echo TikTok scheduler finished. Check data\tiktok-tracker.json for scheduledFor and status.
)
exit /b %PUBLISH_EXIT%
