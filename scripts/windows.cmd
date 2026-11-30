@echo off
setlocal
title QJH DevHub
pushd "%~dp0.." || exit /b 1
where node.exe >nul 2>nul
if errorlevel 1 (
  echo Node.js 24 or later is required: https://nodejs.org/en/download
  set "DEVHUB_RESULT=1"
  goto show
)
if /i "%~1"=="install" (
  node scripts\setup.mjs install
  goto result
)
if /i "%~1"=="doctor" (
  node scripts\setup.mjs doctor
  goto result
)
if /i not "%~1"=="demo" if /i not "%~1"=="local" (
  set "DEVHUB_RESULT=1"
  goto show
)
node scripts\setup.mjs prepare
if errorlevel 1 goto result
if /i "%~1"=="demo" (
  node src\server.mjs --demo
) else (
  node src\server.mjs
)
:result
set "DEVHUB_RESULT=%errorlevel%"
if /i "%~1"=="install" goto show
if /i "%~1"=="doctor" goto show
if "%DEVHUB_RESULT%"=="0" goto done
:show
pause
:done
popd
exit /b %DEVHUB_RESULT%
