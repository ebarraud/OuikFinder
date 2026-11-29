@echo off
rem OuikFinder - installe les lecteurs OuikFinder (double-clic). Mets config.env dans le meme dossier.
cd /d "%~dp0"
net session >nul 2>&1
if %errorlevel% neq 0 (
  echo Demande des droits administrateur...
  powershell -NoProfile -Command "Start-Process '%~f0' -Verb RunAs"
  exit /b
)
echo OuikFinder install.bat v11
echo Telechargement de la derniere version du script d'installation...
if exist "%~dp0install.ps1" del /f /q "%~dp0install.ps1"
  powershell -NoProfile -Command "[Net.ServicePointManager]::SecurityProtocol='Tls12'; Invoke-WebRequest 'https://api.github.com/repos/ebarraud/OuikFinder/contents/vm/install.ps1?ref=main' -Headers @{'Accept'='application/vnd.github.raw'; 'Cache-Control'='no-cache'} -UseBasicParsing -OutFile '%~dp0install.ps1'"
if errorlevel 1 (
  echo Telechargement interrompu.
  pause
  exit /b 1
)
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1"
