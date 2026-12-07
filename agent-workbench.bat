@echo off
setlocal EnableExtensions DisableDelayedExpansion
rem Always start the checkout this script lives in. To launch from the desktop, create a shortcut
rem to this file instead of copying it.
set "launcher=%~dp0start-hidden.wsf"
if exist "%launcher%" goto open

chcp 65001 >nul
echo 找不到 "%launcher%"。请在项目目录中运行 agent-workbench.bat，或为它创建桌面快捷方式。
pause
exit /b 1

:open
start "" "%SystemRoot%\System32\wscript.exe" //nologo "%launcher%"
