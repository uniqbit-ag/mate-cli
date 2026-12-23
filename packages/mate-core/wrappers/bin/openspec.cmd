@echo off
rem Windows starts no bash script: this runs the openspec wrapper beside it with the bash of Git for Windows.
rem where.exe by its full path, with $PATH:, so neither it nor git is taken from the current folder.
setlocal
set "_openspec_bash="
set "_openspec_git="
for /f "delims=" %%G in ('%SystemRoot%\System32\where.exe $PATH:git 2^>nul') do (
  if not defined _openspec_git set "_openspec_git=%%G"
  if not defined _openspec_bash call :find_bash "%%~dpG"
)
rem A path such as C:\Program Files (x86)\Git closes a parenthesized block early: no path is expanded inside one.
if not defined _openspec_git goto no_git
if not defined _openspec_bash goto no_bash
"%_openspec_bash%" "%~dp0openspec" %*
exit /b %ERRORLEVEL%

:no_git
echo openspec: needs the bash of Git for Windows, and found no git on PATH to find it by. 1>&2
exit /b 1

:no_bash
echo openspec: needs the bash of Git for Windows, and found none beside %_openspec_git%. 1>&2
exit /b 1

:find_bash
for %%B in ("%~1..\bin\bash.exe" "%~1bash.exe" "%~1..\..\bin\bash.exe") do (
  if not defined _openspec_bash if exist "%%~fB" set "_openspec_bash=%%~fB"
)
exit /b 0
