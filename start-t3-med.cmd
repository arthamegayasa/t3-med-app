@echo off
rem Start the built browser app on this computer. Close the window to stop it.
rem T3MED_WORKSPACE may name an existing folder. Never create a workspace on startup.
setlocal DisableDelayedExpansion
cd /d "%~dp0" || exit /b 1
if not exist "apps\server\dist\bin.mjs" (
  echo T3 Med is not built yet. From this folder run: vp run --filter t3 build
  exit /b 1
)
set "T3CODE_LAN=false"
set "T3CODE_TAILSCALE_SERVE=false"
set "T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD=false"
if not defined T3MED_WORKSPACE goto without_workspace
if not exist "%T3MED_WORKSPACE%\." (
  echo T3MED_WORKSPACE must point to an existing folder. T3 Med was not started. 1>&2
  exit /b 1
)
"%LOCALAPPDATA%\vite-plus\bin\node.exe" apps\server\dist\bin.mjs --host 127.0.0.1 --port 3899 --auto-bootstrap-project-from-cwd %* "%T3MED_WORKSPACE%\."
exit /b %errorlevel%

:without_workspace
"%LOCALAPPDATA%\vite-plus\bin\node.exe" apps\server\dist\bin.mjs --host 127.0.0.1 --port 3899 %*
exit /b %errorlevel%
