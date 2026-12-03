@echo off
setlocal DisableDelayedExpansion
set "DEVHUB_DATA=%~dp0.devhub\diagnosis-preview"
set "DEVHUB_DATABASE_URL="
set "DEVHUB_CODEX_CONFIG="
set "DEVHUB_OLLAMA_LOCAL="
set "DEVHUB_SYNTHETIC_REWORK="
set "DEVHUB_PORT=4504"
if defined DEVHUB_DIAGNOSIS_PREVIEW_PORT set "DEVHUB_PORT=%DEVHUB_DIAGNOSIS_PREVIEW_PORT%"
call "%~dp0scripts\windows.cmd" local
exit /b %errorlevel%
