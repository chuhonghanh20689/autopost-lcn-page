@echo off
cd /d "%~dp0"
if not exist logs mkdir logs
for /f %%i in ('powershell -NoProfile -Command "Get-Date -Format yyyy-MM-dd_HH-mm-ss"') do set RUNSTAMP=%%i
call npm run videos:publish >> "logs\video-publisher-%RUNSTAMP%.log" 2>&1
exit /b %ERRORLEVEL%
