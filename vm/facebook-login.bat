@echo off
cd /d "%~dp0"
set PYTHONIOENCODING=utf-8
python ouikalendar_service.py --facebook-login
if errorlevel 1 pause
