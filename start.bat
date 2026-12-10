@echo off
chcp 65001 >nul
cd /d "%~dp0"
title SubDesk

if not exist ".venv\Scripts\python.exe" (
  echo 第一次執行：建立 Python 環境並安裝套件，約需 1-2 分鐘...
  where py >nul 2>nul
  if errorlevel 1 (
    python -m venv .venv
  ) else (
    py -3 -m venv .venv
  )
  if not exist ".venv\Scripts\python.exe" (
    echo.
    echo 找不到 Python。請先到 https://www.python.org/downloads/ 安裝 Python 3.10 以上，
    echo 安裝時記得勾選 "Add python.exe to PATH"，然後再執行一次這個檔案。
    pause
    exit /b 1
  )
  ".venv\Scripts\python.exe" -m pip install --upgrade pip >nul
  ".venv\Scripts\python.exe" -m pip install -r requirements.txt
  if errorlevel 1 (
    echo 套件安裝失敗，請檢查網路後再試一次。
    rmdir /s /q .venv
    pause
    exit /b 1
  )
)

set OPEN_BROWSER=1
".venv\Scripts\python.exe" server.py
pause
