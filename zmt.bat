@echo off
setlocal EnableDelayedExpansion
chcp 65001 > nul
title ZSystems System Maintenance & Emergency Tool (ZMT)

rem Prefer the Node runtime shipped with this install. A system Node may be
rem missing, too old, or belong to another application.
if exist "%~dp0runtime\node\node.exe" (
    if exist "%~dp0scripts\zmt.cjs" (
        "%~dp0runtime\node\node.exe" "%~dp0scripts\zmt.cjs"
        set "RC=!ERRORLEVEL!"
        if not "!RC!"=="9009" exit /b !RC!
        echo Bundled Node could not start. Trying the next option...
    )
)

if exist "%~dp0portable\runtime\node\node.exe" (
    if exist "%~dp0scripts\zmt.cjs" (
        "%~dp0portable\runtime\node\node.exe" "%~dp0scripts\zmt.cjs"
        set "RC=!ERRORLEVEL!"
        if not "!RC!"=="9009" exit /b !RC!
        echo Portable Node could not start. Trying the next option...
    )
)

where node >nul 2>nul
if !ERRORLEVEL! equ 0 (
    if exist "%~dp0scripts\zmt.cjs" (
        node "%~dp0scripts\zmt.cjs"
        set "RC=!ERRORLEVEL!"
        if not "!RC!"=="9009" exit /b !RC!
        echo System Node could not start. Trying PowerShell fallback...
    )
)

if exist "%~dp0scripts\zmt.ps1" (
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\zmt.ps1"
    exit /b !ERRORLEVEL!
)

echo ZMT files are missing from this install: scripts\zmt.cjs and scripts\zmt.ps1
pause
exit /b 1
