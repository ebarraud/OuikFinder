@echo off
rem OuikFinder - installe le module Facebook (double-clic). Mets config.env dans le meme dossier.
cd /d "%~dp0"
net session >nul 2>&1
if %errorlevel% neq 0 (
  echo Demande des droits administrateur...
  powershell -NoProfile -Command "Start-Process '%~f0' -Verb RunAs"
  exit /b
)
if not exist "%~dp0install.ps1" (
  echo Telechargement du script d'installation...
  powershell -NoProfile -Command "[Net.ServicePointManager]::SecurityProtocol='Tls12'; Invoke-WebRequest 'https://raw.githubusercontent.com/ebarraud/OuikFinder/main/vm-facebook/install.ps1' -OutFile '%~dp0install.ps1'"
)
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1"
