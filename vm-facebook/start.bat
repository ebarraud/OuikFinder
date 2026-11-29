@echo off
rem Lance le module Facebook d'OuikFinder (relance automatique en cas d'arret).
rem Le journal est ecrit dans service.log.
cd /d "%~dp0"
set PYTHONUNBUFFERED=1
set PYTHONIOENCODING=utf-8
:loop
python fb_service.py >> service.log 2>&1
echo %date% %time% service arrete, redemarrage dans 30 s >> service.log
ping -n 31 127.0.0.1 >nul
goto loop
