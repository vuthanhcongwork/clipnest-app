@echo off
rem Double-click: builds an installer that includes the Client IDs entered in the installed app.
chcp 65001 >nul
cd /d "%~dp0"
node scripts\import-clients.js || goto failed
call npm run dist || goto failed
explorer dist
exit /b 0
:failed
echo.
echo Build failed. Take a screenshot of this window.
pause
exit /b 1
