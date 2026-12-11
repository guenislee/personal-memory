@echo off
cd /d "%~dp0.."
if not exist "state" mkdir "state"
node dist\cli.js consolidate --days=2 >> "state\consolidator.log" 2>&1
