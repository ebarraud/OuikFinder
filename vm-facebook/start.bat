@echo off
rem Lance le module Facebook d'OuikFinder (relance automatique en cas d'arret)
cd /d "%~dp0"
:loop
python fb_service.py
echo Service arrete, redemarrage dans 30 s...
timeout /t 30 /nobreak >nul
goto loop
