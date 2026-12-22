@echo off
setlocal EnableExtensions
chcp 65001 >nul 2>&1
:: One-click uninstall: removes the installed plugin and its per-conversation runtime data.
:: Options: --keep-data (keep archived logs/checkpoints)  --yes (skip confirmation)  --no-pause
set "MAIN_BAT="
if exist "%~dp0自动压缩上下文插件一键部署.bat" set "MAIN_BAT=%~dp0自动压缩上下文插件一键部署.bat"
if not defined MAIN_BAT if exist "%~dp0deploy-context-compactor.bat" set "MAIN_BAT=%~dp0deploy-context-compactor.bat"
if not defined MAIN_BAT (
  echo [ERROR] Cannot find 自动压缩上下文插件一键部署.bat in "%~dp0".
  pause
  exit /b 1
)
set "SKIP_CONFIRM=0"
for %%A in (%*) do (
  if /I "%%~A"=="--yes" set "SKIP_CONFIRM=1"
  if /I "%%~A"=="--no-pause" set "SKIP_CONFIRM=1"
)
if "%SKIP_CONFIRM%"=="0" (
  echo This will uninstall context-compactor from "%USERPROFILE%\.gemini\config\plugins\context-compactor"
  echo and clean its runtime data ^(state files, compacted_logs, checkpoints^).
  choice /C YN /M "Continue"
  if errorlevel 2 (
    echo Cancelled.
    pause
    exit /b 0
  )
)
set "PASS_ARGS="
for %%A in (%*) do if /I not "%%~A"=="--yes" call set "PASS_ARGS=%%PASS_ARGS%% %%~A"
call "%MAIN_BAT%" --uninstall %PASS_ARGS%
exit /b %ERRORLEVEL%
