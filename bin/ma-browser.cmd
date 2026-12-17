@echo off
rem `ma-browser` on Windows: windows-deploy-cleanup.ps1 puts this folder on the user PATH.
node "%~dp0..\dist\cli.js" %*
exit /b %ERRORLEVEL%
