@echo off
chcp 65001 >nul
echo [Personal Memory] 正在重启服务...
powershell -NoProfile -Command "$pids = Get-NetTCPConnection -LocalPort 2433 -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique; foreach ($id in $pids) { Stop-Process -Id $id -Force -ErrorAction SilentlyContinue }"
timeout /t 1 /nobreak >nul
schtasks /run /tn "PersonalMemory-Server" >nul 2>&1
if errorlevel 1 (
    wscript.exe "%~dp0start-server-hidden.vbs"
)
timeout /t 2 /nobreak >nul
powershell -NoProfile -Command "try { $h = Invoke-RestMethod 'http://127.0.0.1:2433/health' -TimeoutSec 3; Write-Host ('状态正常 | 文档数: ' + $h.status.totalFiles + ' | 向量数: ' + $h.status.embeddedFiles + ' | 鉴权: ' + $h.authRequired) -ForegroundColor Green } catch { Write-Host '启动失败，请查看 state\server.log' -ForegroundColor Red }"
echo.
pause
