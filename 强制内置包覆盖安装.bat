@echo off
setlocal EnableExtensions
chcp 65001 >nul 2>&1
:: Force overwrite install from the embedded single-file bundle (ignores local source).
set "MAIN_BAT="
if exist "%~dp0自动压缩上下文插件一键部署.bat" set "MAIN_BAT=%~dp0自动压缩上下文插件一键部署.bat"
if not defined MAIN_BAT if exist "%~dp0deploy-context-compactor.bat" set "MAIN_BAT=%~dp0deploy-context-compactor.bat"
if not defined MAIN_BAT (
  echo [ERROR] Cannot find 自动压缩上下文插件一键部署.bat in "%~dp0".
  pause
  exit /b 1
)
call "%MAIN_BAT%" --embedded-only %*
exit /b %ERRORLEVEL%
