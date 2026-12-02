<#
.SYNOPSIS
    以 Streamable HTTP 方式常驻运行 win11-sandbox-agent。

.DESCRIPTION
    幂等：已经在跑就只报告状态，不重复启动。
    日志写入 %TEMP%\win11-sandbox-agent-http.log。

.PARAMETER Port
    监听端口，默认 3200。

.PARAMETER HostAddress
    监听地址，默认 127.0.0.1。改成 0.0.0.0 会暴露到局域网，务必同时设 -Token。

.PARAMETER Token
    Bearer Token。留空则不做鉴权（仅限本机使用）。

.PARAMETER Stateless
    无状态模式。

.PARAMETER Stop
    停止正在运行的服务。

.PARAMETER Status
    只查看状态。

.PARAMETER Install
    注册开机自启的计划任务（当前用户，无需管理员）。

.PARAMETER Uninstall
    移除开机自启计划任务。

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\scripts\serve-http.ps1
    powershell -ExecutionPolicy Bypass -File .\scripts\serve-http.ps1 -Status
    powershell -ExecutionPolicy Bypass -File .\scripts\serve-http.ps1 -Stop
    powershell -ExecutionPolicy Bypass -File .\scripts\serve-http.ps1 -Install
#>
[CmdletBinding()]
param(
    [int]$Port = 3200,
    [string]$HostAddress = '127.0.0.1',
    [string]$Token = '',
    [switch]$Stateless,
    [switch]$Stop,
    [switch]$Status,
    [switch]$Install,
    [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$cliPath = Join-Path $projectRoot 'bin\cli.js'
$logPath = Join-Path $env:TEMP 'win11-sandbox-agent-http.log'
$taskName = 'win11-sandbox-agent-http'

function Get-NodeExe {
    foreach ($c in @(
        'E:\Bin-tool\nodejs\node.exe',
        (Join-Path $env:ProgramFiles 'nodejs\node.exe'),
        (Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe')
    )) { if (Test-Path -LiteralPath $c) { return (Resolve-Path -LiteralPath $c).Path } }
    $cmd = Get-Command node -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    throw '找不到 node.exe'
}

function Test-PortOpen([int]$P) {
    $client = New-Object System.Net.Sockets.TcpClient
    try {
        $ar = $client.BeginConnect('127.0.0.1', $P, $null, $null)
        if ($ar.AsyncWaitHandle.WaitOne(400)) { $client.EndConnect($ar); return $true }
        return $false
    } catch { return $false } finally { $client.Close() }
}

function Get-Health([int]$P) {
    try {
        return Invoke-RestMethod -Uri "http://127.0.0.1:$P/health" -TimeoutSec 5
    } catch { return $null }
}

if (-not (Test-Path -LiteralPath $cliPath)) { throw "找不到 $cliPath" }

# ---------- 卸载 ----------
if ($Uninstall) {
    $t = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    if ($t) { Unregister-ScheduledTask -TaskName $taskName -Confirm:$false; Write-Host "已移除计划任务 $taskName" -ForegroundColor Green }
    else { Write-Host '计划任务不存在' -ForegroundColor Yellow }
    return
}

# ---------- 状态 ----------
if ($Status) {
    $h = Get-Health $Port
    if ($h) {
        Write-Host "运行中：$($h.name) v$($h.version)，$($h.tools) 个工具" -ForegroundColor Green
        Write-Host "  端点      : http://$HostAddress`:$Port$($h.endpoint)"
        Write-Host "  模式      : $(if($h.stateless){'无状态'}else{'有状态'})"
        Write-Host "  活跃会话  : $($h.activeSessions)"
        $nodeProcs = Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
            Where-Object { $_.CommandLine -like "*$Port*" }
        foreach ($np in $nodeProcs) { Write-Host "  PID       : $($np.ProcessId)" }
    } else {
        Write-Host "未运行（端口 $Port 无响应）" -ForegroundColor Yellow
    }
    $t = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    Write-Host "  开机自启  : $(if($t){'已启用'}else{'未启用'})"
    return
}

# ---------- 停止 ----------
if ($Stop) {
    $procs = Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -like '*win11-sandbox-agent*--http*' -and $_.CommandLine -like "*$Port*" }
    if (-not $procs) { Write-Host "没有找到端口 $Port 上的实例" -ForegroundColor Yellow; return }
    foreach ($p in $procs) {
        Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
        Write-Host "已停止 PID $($p.ProcessId)" -ForegroundColor Green
    }
    return
}

# ---------- 安装自启 ----------
if ($Install) {
    $nodeExe = Get-NodeExe
    $argLine = "`"$cliPath`" --http --port $Port --host $HostAddress"
    if ($Token) { $argLine += " --token $Token" }
    if ($Stateless) { $argLine += ' --stateless' }

    $action = New-ScheduledTaskAction -Execute $nodeExe -Argument $argLine -WorkingDirectory $projectRoot
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
    $principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited

    Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
    Write-Host "已注册开机自启：$taskName" -ForegroundColor Green
    Write-Host "  命令: $nodeExe $argLine"
    Start-ScheduledTask -TaskName $taskName
    Start-Sleep -Seconds 3
    $h = Get-Health $Port
    if ($h) { Write-Host "  已启动并探活成功: http://$HostAddress`:$Port$($h.endpoint)" -ForegroundColor Green }
    else { Write-Host "  已下发启动，但探活未响应，请查看 $logPath" -ForegroundColor Yellow }
    return
}

# ---------- 启动 ----------
if (Test-PortOpen $Port) {
    $h = Get-Health $Port
    Write-Host "端口 $Port 已在监听，无需重复启动" -ForegroundColor Yellow
    if ($h) { Write-Host "  已有服务: $($h.name) v$($h.version)  端点 $($h.endpoint)" }
    return
}

$nodeExe = Get-NodeExe
$args = @($cliPath, '--http', '--port', "$Port", '--host', $HostAddress)
if ($Token) { $args += @('--token', $Token) }
if ($Stateless) { $args += '--stateless' }

Remove-Item $logPath -Force -ErrorAction SilentlyContinue
$p = Start-Process -FilePath $nodeExe -ArgumentList $args -WorkingDirectory $projectRoot `
    -RedirectStandardOutput "$env:TEMP\win11-sandbox-agent-http.out" `
    -RedirectStandardError $logPath `
    -PassThru -WindowStyle Hidden

$ready = $false
for ($i = 0; $i -lt 30; $i++) {
    Start-Sleep -Milliseconds 300
    if (Test-PortOpen $Port) { $ready = $true; break }
}

if ($ready) {
    Write-Host "已启动（PID $($p.Id)）" -ForegroundColor Green
    Write-Host "  端点: http://$HostAddress`:$Port/mcp"
    Write-Host "  日志: $logPath"
    if (-not $Token) { Write-Host "  提示: 当前无鉴权，仅建议本机使用；对外暴露请加 -Token" -ForegroundColor Yellow }
} else {
    Write-Host "启动失败，日志：" -ForegroundColor Red
    Get-Content $logPath -Raw -ErrorAction SilentlyContinue
    exit 1
}