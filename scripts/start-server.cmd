@echo off
cd /d "%~dp0.."
if not exist "state" mkdir "state"
node dist\cli.js serve >> "state\server.log" 2>&1
