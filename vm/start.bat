@echo off
rem Le superviseur relance uniquement le lecteur OuikFinder qu'il a demarre.
cd /d "%~dp0"
set PYTHONUNBUFFERED=1
set PYTHONIOENCODING=utf-8
python supervise.py >> service.log 2>&1
exit /b %errorlevel%
