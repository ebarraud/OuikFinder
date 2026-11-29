@echo off
rem OuikFinder - installe le lecteur Ouikalendar (double-clic). Mets config.env dans le meme dossier.
cd /d "%~dp0"
net session >nul 2>&1
if %errorlevel% neq 0 (
  echo Demande des droits administrateur...
  powershell -NoProfile -Command "Start-Process '%~f0' -Verb RunAs"
  exit /b
)
echo OuikFinder install.bat v6 (29/11/2026)
echo Telechargement de la derniere version du script d'installation...
if exist "%~dp0install.ps1" del /f /q "%~dp0install.ps1"
  powershell -NoProfile -Command "[Net.ServicePointManager]::SecurityProtocol='Tls12'; Invoke-WebRequest 'https://raw.githubusercontent.com/ebarraud/OuikFinder/main/vm/install.ps1?nocache=%RANDOM%%RANDOM%' -Headers @{'Cache-Control'='no-cache'} -OutFile '%~dp0install.ps1'"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1"
