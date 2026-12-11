@echo off
cd /d "%~dp0.."
if not exist "state" mkdir "state"
node dist\cli.js collect >> "state\collector.log" 2>&1
