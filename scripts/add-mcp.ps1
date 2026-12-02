<#
.SYNOPSIS
    一键把 win11-sandbox-agent 写入各 MCP 客户端配置（幂等，可反复执行）。

.DESCRIPTION
    三种模式：
      Http        远端配置：{ "type": <客户端各自的类型>, "url": <HttpUrl> }
                  服务需先用 scripts\serve-http.ps1 常驻启动
      Npx(默认)   command = npx（默认绝对路径 npx.cmd），args = -y <PackageSpec>
      Abs         command = <绝对路径 node.exe>，args = <绝对路径 bin\cli.js>

    写入前自动备份 *.bak-yyyyMMdd-HHmmss；其他 server 原样保留；
    UTF-8 无 BOM 写入；写完回读校验。

.PARAMETER Target
    All（默认）| ClaudeDesktop | ClaudeCode | Cherry
    Cherry 只打印，不改文件（Cherry 的 MCP 配置在 sqlite 里，请在 UI 粘贴）。

.PARAMETER Mode
    Http | Npx（默认）| Abs

.PARAMETER HttpUrl
    Http 模式下的端点，默认 http://127.0.0.1:3200/mcp

.PARAMETER PackageSpec
    Npx 模式下的包名，必须是合法 npm 名：name 或 @scope/name；也接受本地目录路径。

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\scripts\add-mcp.ps1 -Mode Http
    powershell -ExecutionPolicy Bypass -File .\scripts\add-mcp.ps1 -Mode Http -Target Cherry
    powershell -ExecutionPolicy Bypass -File .\scripts\add-mcp.ps1
    powershell -ExecutionPolicy Bypass -File .\scripts\add-mcp.ps1 -Mode Abs
#>
[CmdletBinding()]
param(
    [ValidateSet('All', 'ClaudeDesktop', 'ClaudeCode', 'Cherry')]
    [string]$Target = 'All',

    [ValidateSet('Http', 'Npx', 'Abs')]
    [string]$Mode = 'Npx',

    [string]$HttpUrl = 'http://127.0.0.1:3200/mcp',

    [string]$PackageSpec = '@win11-sandbox-agent/mcp',

    [string]$NpxCommand = '',

    [string]$ServerName = 'win11-sandbox-agent'
)

$ErrorActionPreference = 'Stop'
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

function Write-Step($m) { Write-Host "==> $m" -ForegroundColor Cyan }
function Write-Ok($m)   { Write-Host "    [OK] $m" -ForegroundColor Green }
function Write-Warn2($m){ Write-Host "    [!]  $m" -ForegroundColor Yellow }

# ---------- 1. 参数校验 ----------
$reScoped    = '^@[a-z0-9][a-z0-9._-]*/[a-z0-9][a-z0-9._-]*$'
$reUnscoped  = '^[a-z0-9][a-z0-9._-]*$'
$isLocalPath = $PackageSpec -match '^[A-Za-z]:[\\/]' -or $PackageSpec -match '^\.{1,2}[\\/]'

if ($Mode -eq 'Npx' -and -not $isLocalPath) {
    if ($PackageSpec -notmatch $reScoped -and $PackageSpec -notmatch $reUnscoped) {
        throw "包名不合法: '$PackageSpec'`n       npm 只接受 'name' 或 '@scope/name'。`n       形如 '@win11-sandbox-agent' 的名字缺少 '/name' 段，会报 EINVALIDTAGNAME。`n       合法写法例: @win11-sandbox-agent/mcp  或  win11-sandbox-agent"
    }
}
if ($Mode -eq 'Http' -and $HttpUrl -notmatch '^https?://') {
    throw "HttpUrl 必须以 http:// 或 https:// 开头，收到: $HttpUrl"
}

# ---------- 2. 解析绝对路径 ----------
$projectRoot = Split-Path -Parent $PSScriptRoot
$cliPath = Join-Path $projectRoot 'bin\cli.js'
if (-not (Test-Path -LiteralPath $cliPath)) {
    throw "找不到入口文件: $cliPath（请在项目内的 scripts\ 目录下运行本脚本）"
}

$nodeExe = $null
foreach ($c in @(
    'E:\Bin-tool\nodejs\node.exe',
    (Join-Path $env:ProgramFiles 'nodejs\node.exe'),
    (Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe')
)) { if (Test-Path -LiteralPath $c) { $nodeExe = $c; break } }
if (-not $nodeExe) {
    $cmd = Get-Command node -ErrorAction SilentlyContinue
    if ($cmd) { $nodeExe = $cmd.Source }
}
if (-not $nodeExe) { throw '找不到 node.exe，请先安装 Node.js >= 18' }
$nodeExe = (Resolve-Path -LiteralPath $nodeExe).Path
$nodeDir = Split-Path -Parent $nodeExe

if (-not (Test-Path -LiteralPath (Join-Path $projectRoot 'node_modules\@modelcontextprotocol\sdk'))) {
    Write-Warn2 '缺少依赖，正在执行 npm install ...'
    & (Join-Path $nodeDir 'npm.cmd') install --prefix $projectRoot --no-audit --no-fund
}

if ($Mode -ne 'Http') {
    Write-Step "项目根目录 : $projectRoot"
    Write-Ok   "node.exe   : $nodeExe"
    Write-Ok   "入口 cli.js: $cliPath"
}

# ---------- 3. 生成配置 ----------
switch ($Mode) {
    'Http' {
        Write-Step "HTTP 模式 : $HttpUrl"
        # 探活，仅作提示，不阻断
        try {
            $h = Invoke-RestMethod -Uri ($HttpUrl -replace '/mcp$', '/health') -TimeoutSec 4
            Write-Ok "服务在线：$($h.name) v$($h.version)，$($h.tools) 个工具，活跃会话 $($h.activeSessions)"
        } catch {
            Write-Warn2 "服务未响应（$HttpUrl）。请先运行 scripts\serve-http.ps1 启动，否则客户端会连不上。"
        }
        $serverCfg = [ordered]@{ url = $HttpUrl }
    }
    'Abs' {
        Write-Step "项目根目录 : $projectRoot"
        $serverCfg = [ordered]@{
            command = $nodeExe
            args    = @($cliPath)
        }
    }
    default {
        if ([string]::IsNullOrWhiteSpace($NpxCommand)) {
            $absNpx = Join-Path $nodeDir 'npx.cmd'
            if (Test-Path -LiteralPath $absNpx) {
                $npxToUse = (Resolve-Path -LiteralPath $absNpx).Path
                Write-Ok "npx        : $npxToUse  (绝对路径)"
            } else {
                $npxToUse = 'npx'
                Write-Warn2 '未找到 npx.cmd，回退到 PATH 上的裸 npx'
            }
        } else {
            $npxToUse = $NpxCommand
            Write-Ok "npx        : $npxToUse  (指定)"
        }
        $serverCfg = [ordered]@{
            command = $npxToUse
            args    = @('-y', $PackageSpec)
        }
        Write-Ok "包名        : $PackageSpec"
    }
}

function Show-Block($cfg) {
    $b = [pscustomobject]@{}
    $b | Add-Member -NotePropertyName $ServerName -NotePropertyValue ([pscustomobject]$cfg)
    $b | ConvertTo-Json -Depth 10 | Write-Host
}

# ---------- 4. 分发 ----------
if ($Target -eq 'Cherry') {
    Write-Host ''
    Write-Step 'Cherry Studio'
    Write-Warn2 'Cherry Studio 的 MCP 配置保存在 cherrystudio.sqlite，脚本不改数据库。'
    Write-Host ''
    Write-Step '要在 UI 里填的内容'
    if ($Mode -eq 'Http') {
        Show-Block ([ordered]@{ type = 'streamableHttp'; url = $HttpUrl })
        Write-Host '    服务器类型选 Streamable HTTP，URL 填上面的 url。' -ForegroundColor White
    } else {
        Show-Block $serverCfg
        Write-Host '    服务器类型选 STDIO，命令填上面 command + args（一行）。' -ForegroundColor White
    }
    return
}

$targets = @()
if ($Target -in @('All', 'ClaudeDesktop')) {
    $targets += [pscustomobject]@{
        Name     = 'Claude Desktop'
        Path     = (Join-Path $env:APPDATA 'Claude\claude_desktop_config.json')
        HttpType = 'streamableHttp'
    }
}
if ($Target -in @('All', 'ClaudeCode')) {
    $targets += [pscustomobject]@{
        Name     = 'Claude Code'
        Path     = (Join-Path $env:USERPROFILE '.claude.json')
        HttpType = 'http'
    }
}

foreach ($t in $targets) {
    Write-Host ''
    Write-Step "$($t.Name)  ->  $($t.Path)"

    if (-not (Test-Path -LiteralPath (Split-Path -Parent $t.Path))) {
        Write-Warn2 '目录不存在，跳过（该客户端可能未安装）'
        continue
    }

    # HTTP 模式按客户端各自的 type 取值
    if ($Mode -eq 'Http') {
        $cfgForTarget = [ordered]@{
            type = $t.HttpType
            url  = $HttpUrl
        }
    } else {
        $cfgForTarget = $serverCfg
    }

    Write-Host ''
    Write-Step '写入内容'
    Show-Block $cfgForTarget

    if (Test-Path -LiteralPath $t.Path) {
        $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
        $bak = "$($t.Path).bak-$stamp"
        Copy-Item -LiteralPath $t.Path -Destination $bak -Force
        Write-Ok "已备份 -> $(Split-Path -Leaf $bak)"

        $raw = [IO.File]::ReadAllText($t.Path, [Text.Encoding]::UTF8)
        if ([string]::IsNullOrWhiteSpace($raw)) {
            $doc = [pscustomobject]@{}
        } else {
            try {
                $doc = $raw | ConvertFrom-Json -ErrorAction Stop
            } catch {
                Write-Warn2 "原文件不是合法 JSON，已跳过（未改动文件，备份: $bak）"
                continue
            }
        }
    } else {
        $doc = [pscustomobject]@{}
        Write-Ok '文件不存在，将新建'
    }

    if ($null -eq $doc.PSObject.Properties['mcpServers']) {
        $doc | Add-Member -NotePropertyName 'mcpServers' -NotePropertyValue ([pscustomobject]@{})
    }
    $prop = $doc.mcpServers.PSObject.Properties[$ServerName]
    $existed = ($null -ne $prop)
    if ($existed) {
        $prop.Value = [pscustomobject]$cfgForTarget
    } else {
        $doc.mcpServers | Add-Member -NotePropertyName $ServerName -NotePropertyValue ([pscustomobject]$cfgForTarget)
    }

    [IO.File]::WriteAllText($t.Path, ($doc | ConvertTo-Json -Depth 100), $Utf8NoBom)

    $check = [IO.File]::ReadAllText($t.Path, [Text.Encoding]::UTF8) | ConvertFrom-Json
    $entry = $check.mcpServers.PSObject.Properties[$ServerName].Value

    $ok = $false
    if ($Mode -eq 'Http') {
        $ok = ($entry.url -eq $HttpUrl) -and ($entry.type -eq $t.HttpType)
    } else {
        $argOk = ($entry.args -join "`u{1}") -eq ($cfgForTarget.args -join "`u{1}")
        $ok = ($entry.command -eq $cfgForTarget.command) -and $argOk
    }

    if ($ok) {
        $verb = if ($existed) { '已更新' } else { '已新增' }
        $others = @($check.mcpServers.PSObject.Properties.Name) | Where-Object { $_ -ne $ServerName }
        $otherText = if ($others.Count -gt 0) { $others -join ', ' } else { '无' }
        Write-Ok "$verb $ServerName（回读校验通过；其余 server 保留: $otherText）"
    } else {
        Write-Warn2 '回读校验失败，请检查文件'
    }
}

Write-Host ''
Write-Step '完成'
Write-Host '  重启对应客户端后生效。' -ForegroundColor White
if ($Mode -eq 'Http') {
    Write-Host '  服务管理: .\scripts\serve-http.ps1 / -Status / -Stop / -Install' -ForegroundColor DarkGray
}
if ($Mode -eq 'Npx' -and -not $isLocalPath) {
    Write-Host "  提示: '$PackageSpec' 必须先发布到 npm，否则 npx 会 404。" -ForegroundColor DarkGray
    Write-Host "        暂不发布时改用本地目录: -PackageSpec '$projectRoot'" -ForegroundColor DarkGray
}