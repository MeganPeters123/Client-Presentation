@echo off
rem Daily scheduled run: touch Supabase so the free plan does not pause the project.
cd /d "%~dp0"
if not defined APPDATA set "APPDATA=%USERPROFILE%\AppData\Roaming"
set "PY=%LOCALAPPDATA%\Programs\Python\Python312\python.exe"
if not exist "%PY%" set "PY=python"
"%PY%" keep_awake.py >> keep-awake-log.txt 2>&1
