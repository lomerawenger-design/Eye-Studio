@echo off
setlocal
cd /d "%~dp0"

where node >nul 2>&1
if errorlevel 1 (
    echo [ERROR] Node.js 18+ is required. Download it from https://nodejs.org/
    pause
    exit /b 1
)

if not exist "%~dp0engine\llama-server.exe" (
    echo [Eye Studio] llama-server.exe not found in .\engine\
    echo Downloading the latest llama.cpp engine automatically...
    powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\install-engine.ps1"
    if errorlevel 1 (
        echo [ERROR] Engine download failed. You can also place llama-server.exe into .\engine\ manually.
        pause
        exit /b 1
    )
)

start "" wscript.exe "%~dp0launch.vbs"
exit /b 0
