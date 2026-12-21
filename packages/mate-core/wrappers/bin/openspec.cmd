@echo off
rem Windows starts no bash script: this runs the openspec wrapper beside it with the bash of Git for Windows.
setlocal
set "_openspec_bash="
for /f "delims=" %%G in ('where git 2^>nul') do if not defined _openspec_bash call :find_bash "%%~dpG"
if not defined _openspec_bash (
  echo openspec: needs the bash of Git for Windows, and found no git on PATH to find it by. 1>&2
  exit /b 1
)
"%_openspec_bash%" "%~dp0openspec" %*
exit /b %ERRORLEVEL%

:find_bash
for %%B in ("%~1..\bin\bash.exe" "%~1bash.exe" "%~1..\..\bin\bash.exe") do (
  if not defined _openspec_bash if exist "%%~fB" set "_openspec_bash=%%~fB"
)
exit /b 0
