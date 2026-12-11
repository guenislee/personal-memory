@echo off
chcp 65001 >nul
echo [Personal Memory] 正在停止服务...
powershell -NoProfile -Command "$pids = Get-NetTCPConnection -LocalPort 2433 -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique; if (-not $pids) { Write-Host '当前没有运行中的服务。' -ForegroundColor Yellow } else { foreach ($id in $pids) { Stop-Process -Id $id -Force -ErrorAction SilentlyContinue }; Write-Host '服务已停止。' -ForegroundColor Green }"
echo.
pause
