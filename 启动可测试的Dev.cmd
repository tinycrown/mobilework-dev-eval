@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"
node src\start-dev.mjs %*
set "RESULT=%ERRORLEVEL%"
if not "%RESULT%"=="0" if not defined MW_DEV_EVAL_NO_PAUSE pause
exit /b %RESULT%
