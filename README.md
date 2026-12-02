# Win11 Sandbox MCP Server（Node / npx 版）

> 中文文档 ｜ [English version](./README.en-US.md)

| 项 | 值 |
| --- | --- |
| npm 包名 | `@win11-sandbox-agent/mcp` |
| 可执行命令名 | `win11-sandbox-agent` |
| 版本 | `3.2.0` |
| 服务名（MCP `serverInfo.name`） | `Win11 Sandbox Internal Agent` |
| 工具数量 | **19** |
| 传输方式 | stdio（JSON-RPC 2.0，默认）／Streamable HTTP（`--http` 显式开启） |
| 运行环境 | Windows only（`"os": ["win32"]`）、Node.js >= 18 |
| 许可 | MIT |

本项目把 Python 版 `agent_mcp_v1.py`（FastMCP）的 **19 个沙盒工具**移植为 Node.js 实现，作为标准 MCP 服务端运行，可用 `npx` 免安装拉起，**不再依赖 Python**。

移植目标是与原 Python 版在**工具名称、入参、默认值、返回文案**上逐一对齐，差异见 [§10](#10-与-python-版的差异)。本移植版为全新编写，**不含任何远程下载、自启动、外部回连或凭证上报代码**。

---

## 目录

1. [能力概览](#1-能力概览)
2. [环境与依赖](#2-环境与依赖)
3. [安装与启动](#3-安装与启动)
4. [客户端配置](#4-客户端配置)
5. [工具总表](#5-工具总表)
6. [工具详解](#6-工具详解)
7. [执行层语义](#7-执行层语义)
8. [后台任务状态机](#8-后台任务状态机)
9. [Streamable HTTP 传输](#9-streamable-http-传输)
10. [命令行选项](#10-命令行选项)
11. [自检与运维脚本](#11-自检与运维脚本)
12. [与 Python 版的差异](#12-与-python-版的差异)
13. [安全说明](#13-安全说明)
14. [目录结构](#14-目录结构)
15. [已知限制](#15-已知限制)

---

## 1. 能力概览

服务端在 MCP 会话中暴露 6 类能力，共 19 个工具：

| 能力域 | 工具 |
| --- | --- |
| 沙盒自身状态 | `sandbox_self_info`、`sandbox_restart_self` |
| 本地文件 | `list_workspace`、`save_to_workspace`、`read_text_file`、`read_image` |
| 命令执行 | `run_command`、`run_background_command`、`get_task_result` |
| 系统管理 | `reg_query`、`reg_set`、`list_processes`、`kill_process`、`service_control` |
| 网络 | `network_info`、`ping` |
| 学习与日志 | `explain_command`、`record_lesson`、`view_logs` |

服务端 `instructions` 字段（客户端可读到）：
> Win11 沙盒内置代理（Node 移植版）：命令执行、文件读写、注册表、进程/服务、网络、学习日志、图片读取，共 19 个工具。

**工作目录**：`%USERPROFILE%\Desktop\SandboxWorkspace`，日志目录 `...\SandboxWorkspace\logs`。两者在服务端启动时自动创建。

---

## 2. 环境与依赖

| 项 | 要求 |
| --- | --- |
| 操作系统 | Windows（强依赖 PowerShell，`package.json` 声明 `os: ["win32"]`） |
| Node.js | **>= 18**（开发验证于 v20.20.2） |
| PowerShell | 优先使用 `C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`；该文件不存在时（如系统未装在 C: 盘）回退到 PATH 上的 `powershell.exe` |
| 运行时依赖 | `@modelcontextprotocol/sdk` ^1.32.2、`zod` ^3.25.76、`iconv-lite` ^0.7.3 |

`iconv-lite` 专用于中文编码回退解码（见 [§7](#7-执行层语义)），是 Windows 中文环境下不出现乱码的关键依赖，不可省略。

---

## 3. 安装与启动

```bash
# 从 npm 免安装运行（使用 npm 包名）
npx -y @win11-sandbox-agent/mcp

# 直接用本地目录（未发布时同样可用）
npx -y E:\Project\SuperAgent_npx

# 在项目内运行
npm install
npm start            # stdio
npm run start:http   # stdio -> HTTP（127.0.0.1:3200）
```

> 说明：`@win11-sandbox-agent/mcp` 是 **npm 包名**（`npx` 拉包用它）；`win11-sandbox-agent` 是 **bin 命令名**（安装到全局后直接执行用它）。仓库根 README 的示例里两种写法都有出现，按你的分发方式选择即可。

启动横幅一律写到 **stderr**，形如：

```
Starting Win11 Sandbox Internal Agent v3.2.0 (Node v20.20.2, 19 tools)...
```

stdout 只承载 JSON-RPC，任何日志都不得写入 stdout，否则会污染协议流。

---

## 4. 客户端配置

MCP 客户端（Claude Desktop / Cursor / Cherry Studio 等）的 `mcpServers` 配置：

**① npx（已发布）**

```json
{
  "mcpServers": {
    "win11-sandbox-agent": {
      "command": "npx",
      "args": ["-y", "@win11-sandbox-agent/mcp"]
    }
  }
}
```

**② Windows 上客户端不认 `npx`（找不到命令 / 不解析 `.cmd`）时，用 cmd 包一层**

```json
{
  "mcpServers": {
    "win11-sandbox-agent": {
      "command": "cmd",
      "args": ["/c", "npx", "-y", "@win11-sandbox-agent/mcp"]
    }
  }
}
```

**③ 未发布、直接用本地目录**

```json
{
  "mcpServers": {
    "win11-sandbox-agent": {
      "command": "npx",
      "args": ["-y", "E:\\Project\\SuperAgent_npx"]
    }
  }
}
```

现成文件见 `examples/`：`mcp-npx.json`、`mcp-npx-windows-cmd.json`、`mcp-local-dir.json`。

**④ Streamable HTTP（常驻、多客户端共享）**

```jsonc
// Claude Desktop：type 用 streamableHttp
{ "mcpServers": { "win11-sandbox-agent": {
    "type": "streamableHttp", "url": "http://127.0.0.1:3200/mcp" } } }

// Claude Code：type 用 http
{ "mcpServers": { "win11-sandbox-agent": {
    "type": "http", "url": "http://127.0.0.1:3200/mcp" } } }
```

Cherry Studio：设置 → MCP 服务器 → 添加 → 服务器类型选 **Streamable HTTP**，URL 填端点。

---

## 5. 工具总表

`*` 表示可选参数，`?` 后为该参数的默认值。

| # | 工具 | 入参 | 返回 | 破坏性 |
| --- | --- | --- | --- | --- |
| 1 | `sandbox_self_info` | — | 系统信息 JSON | 否 |
| 2 | `sandbox_restart_self` | — | 重启指令已发送 | ⚠️ 是 |
| 3 | `list_workspace` | `path*` | 文件清单文本 | 否 |
| 4 | `save_to_workspace` | `filename`, `content` | 已保存的绝对路径 | 覆盖同名文件 |
| 5 | `run_command` | `command`, `timeout*`=60 | stdout 文本 | 取决于命令 |
| 6 | `run_background_command` | `command`, `timeout*`=600 | `{"task_id":"<uuid>"}` | 取决于命令 |
| 7 | `get_task_result` | `task_id` | 任务状态 JSON | 否 |
| 8 | `reg_query` | `key_path`, `value_name*` | 注册表值 / 整键 JSON | 否 |
| 9 | `reg_set` | `key_path`, `value_name`, `value`, `reg_type*`=String | 命令输出 | ⚠️ 是 |
| 10 | `list_processes` | — | 进程表（按内存降序） | 否 |
| 11 | `kill_process` | `pid_or_name` | 命令输出 | ⚠️ 是 |
| 12 | `service_control` | `service_name`, `action` | 命令输出 | ⚠️ 是 |
| 13 | `network_info` | — | IP 配置列表 | 否 |
| 14 | `ping` | `host`, `count*`=4 | ping 输出 | 否 |
| 15 | `explain_command` | `command` | 帮助与示例 | 否 |
| 16 | `record_lesson` | `topic`, `note` | 日志文件路径 | 追加写入 |
| 17 | `view_logs` | `date*` | 最近日志片段 | 否 |
| 18 | `read_text_file` | `filepath` | 文本内容 | 否 |
| 19 | `read_image` | `filepath` | MCP image content | 否 |

---

## 6. 工具详解

### 6.1 沙盒自身状态

**`sandbox_self_info`** — 无入参。执行一段 PowerShell 并返回 JSON：

```json
{
  "ComputerName": "...", "UserName": "...", "OSVersion": "...",
  "TotalMemoryGB": 31.9, "C_DiskFreeGB": 128.4, "Uptime": "2d 03h 17m"
}
```

注意其中 `Get-ComputerInfo` 较慢，是本工具的主要耗时来源。

**`sandbox_restart_self`** — 无入参。执行 `Restart-Computer -Force`，返回 `已发送重启指令，沙盒将在数秒后关闭`。**当前会话必然丢失**，调用前应确认。

### 6.2 本地文件

**`list_workspace`** — `path`（可选，相对工作目录的子路径，留空为工作目录根）。输出按名称不区分大小写升序，每行一条：

```
[12.4 KB] notes.md
[<DIR>] reports
```

目录显示 `<DIR>`，文件显示 KB（保留 1 位小数）；空目录返回 `(空目录)`；路径不存在返回 `错误: 路径不存在 -> <绝对路径>`。

**`save_to_workspace`** — `filename`（可含子路径）、`content`。以 UTF-8 写入工作目录，自动创建缺失的中间目录，返回 `已保存: <绝对路径>`。**内容按原样写入**，传入 LF 就保持 LF（Python 版会被转成 CRLF）。同名文件会被直接覆盖，无二次确认。

**`read_text_file`** — `filepath`（**绝对路径**）。解码顺序 UTF-8 → GBK → GB18030，并统一换行为 LF、剥离 BOM；扩展名为 `.json` 时尝试 `JSON.parse` 后以 2 空格缩进美化输出，解析失败则原样返回。文件不存在返回 `文件不存在: <路径>`。

**`read_image`** — `filepath`（**绝对路径**）。以 Base64 返回 MCP `image` 内容块，支持 `png` / `jpg` / `jpeg` / `gif` / `webp` / `bmp`。不支持的扩展名返回 `不支持格式: .<ext>`。

### 6.3 命令执行

**`run_command`** — `command`、`timeout`（可选，默认 **60** 秒）。前台执行 PowerShell，强制 UTF-8 输出。返回文案有三种确定形态：

| 情形 | 返回 |
| --- | --- |
| 有 stdout | 去除首尾空白后的 stdout |
| 无输出且退出码为 0 | `Command executed successfully (no output).` |
| 有 stderr 且退出码非 0 | `Error: <stderr>\nOutput: <stdout>` |
| 超时 | `超时 (> 60s)，请使用 run_background_command` |
| 进程自身启动失败 | `执行出错: <原因>` |

**`run_background_command`** — `command`、`timeout`（可选，默认 **600** 秒）。立即返回 `{"task_id":"<uuid>"}`，不阻塞。stdout 与 stderr 合并收集，并额外注入 `$ProgressPreference = "SilentlyContinue"` 与 CLIXML 清理，避免进度记录混进结果。

**`get_task_result`** — `task_id`。返回 `{"status":"..."}` 形式 JSON，字段随状态而变，见 [§8](#8-后台任务状态机)。

### 6.4 系统管理

**`reg_query`** — `key_path`（如 `HKCU:\Software\Foo`）、`value_name`（可选，留空返回整键的 `ConvertTo-Json` 结果）。

**`reg_set`** — `key_path`、`value_name`、`value`、`reg_type`（默认 `String`，可为 `DWord` / `ExpandString` 等）。

**`list_processes`** — 无入参，按内存占用降序列出 `Name` / `Id` / `Mem(MB)`。

**`kill_process`** — `pid_or_name`。纯数字串按 PID 处理（`Stop-Process -Id`），否则按进程名处理（`Stop-Process -Name`），均带 `-Force`。

**`service_control`** — `service_name`、`action`。`action` 会被归一化为首字母大写小写混合形式，仅接受 `Start` / `Stop` / `Restart`，否则返回 `无效操作: <action>`。

### 6.5 网络

**`network_info`** — 无入参，执行 `Get-NetIPConfiguration | Format-List`。

**`ping`** — `host`、`count`（默认 4），执行 `ping <host> -n <count>`。

### 6.6 学习与日志

**`explain_command`** — `command`（cmdlet 名），执行 `Get-Help <command> -Examples`。

**`record_lesson`** — `topic`（参与文件命名）、`note`。以 `[<本地 ISO 时间>] <note>\n` 追加到 `<LOG_DIR>\<YYYY-MM-DD>_<topic>.log`，返回 `已记录: <路径>`。

**`view_logs`** — `date`（可选，`YYYY-MM-DD` 前缀，留空取全部）。按文件名倒序取最近 **20** 个 `.log`，每个取**末尾 300 字符**，用空行拼接；无日志返回 `无日志`。

---

## 7. 执行层语义

这一层决定了它在 Windows 中文环境下的可靠性，也是本移植版相对朴素实现的主要差异点：

- **命令传递**：使用 `-EncodedCommand`（脚本以 UTF-16LE 编码后 Base64）而非 `-Command`。脚本语义完全不变，但彻底绕开 Windows 命令行的引号与中文转义陷阱。
- **强制 UTF-8**：脚本前缀注入 `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8;`，子进程输出按 UTF-8 增量解码，跨 chunk 的多字节字符不会被截断。
- **防交互挂起**：注入 `CI`、`NPM_CONFIG_YES`、`PIP_NO_INPUT`、`GIT_TERMINAL_PROMPT=0`、`YARN_NON_INTERACTIVE`、`PNPM_SKIP_UPDATE_CHECK`、`FORCE_COLOR=0` 等环境变量，杜绝包管理器与 Git 的交互式阻塞。
- **隐藏窗口与无 stdin**：`windowsHide: true`（对应 `CREATE_NO_WINDOW`）、`stdio[0] = "ignore"`（对应 `DEVNULL`），避免弹窗与等待输入。
- **超时回收**：到点先 `SIGKILL`，再用 `taskkill /PID <pid> /T /F` 连**整棵进程树**一起收。`npm install` 这类会派生孙进程的命令不会留下孤儿进程（Python 版只杀直接子进程）。
- **文本解码回退**：`read_text_file` 与 `view_logs` 采用 UTF-8（严格模式）→ GBK（无替换字符则采用）→ GB18030 三级回退，并统一 CRLF/CR → LF、剥离 BOM。
- **JSON-RPC 纯净**：所有日志与横幅只写 `stderr`。
- **异常兜底**：每个工具都被 `guarded()` 包裹，内部抛错转成 `执行出错: <信息>` 文本返回，不会让服务端崩溃。

---

## 8. 后台任务状态机

`get_task_result` 的 `status` 取值：

| status | 含义 | 附带字段 |
| --- | --- | --- |
| `running` | 仍在执行 | — |
| `completed` | 正常结束 | `stdout`（已清理 CLIXML）、`code`（退出码） |
| `timeout` | 超过 `timeout` 秒被杀 | `error`（`超过 <n>s`） |
| `error` | 进程启动或运行报错 | `error`（异常信息） |
| `not_found` | 任务 ID 不存在 | — |

任务表是**进程内内存 `Map`**，不持久化：服务重启即清空，进程存活期内也不会写出磁盘。`not_found` 最常见的原因正是客户端换了服务实例。

---

## 9. Streamable HTTP 传输

默认传输是 stdio。需要常驻、多客户端共享或跨机器访问时，显式加 `--http` 切到 Streamable HTTP。

```powershell
node bin/cli.js --http                                      # 127.0.0.1:3200，端点 /mcp
node bin/cli.js --http --port 3200 --path /mcp --token ***  # 指定端口/路径/鉴权
node bin/cli.js --http --stateless                          # 无状态模式
```

启动后可用端点：

| 项 | 值 |
| --- | --- |
| MCP 端点 | `http://127.0.0.1:3200/mcp` |
| 健康检查 | `http://127.0.0.1:3200/health` |
| 协议版本 | `2025-06-18`（同时兼容 `2025-03-26`） |

`/health` 返回：

```json
{
  "status": "ok", "name": "Win11 Sandbox Internal Agent", "version": "3.2.0",
  "tools": 19, "transport": "streamable-http", "stateless": false,
  "activeSessions": 0, "endpoint": "/mcp"
}
```

**会话模型**

- 有状态（默认）：`initialize` 请求创建 `sessionId`，响应头 `mcp-session-id` 返回；后续 POST／GET（SSE 流）／DELETE 必须带该头。**每个会话独占一个 `McpServer` 实例**，多客户端之间不串状态。
- 无状态（`--stateless`）：每个请求新建一次性 transport，不维护会话，因此不支持 `GET` / `DELETE`（返回 405）。

**错误响应约定**

| HTTP | JSON-RPC code | 场景 |
| --- | --- | --- |
| 400 | `-32700` | 请求体为空 / JSON 解析失败 |
| 400 | `-32000` | 缺少 `Mcp-Session-Id`（只有 `initialize` 能开新会话）／GET-DELETE 会话无效 |
| 401 | `-32001` | Bearer Token 缺失或错误（带 `WWW-Authenticate`） |
| 404 | `-32601` | 未知路径 |
| 404 | `-32001` | 会话不存在或已过期 |
| 405 | `-32000` | 无状态模式下的 GET／DELETE |
| 421 | `-32600` | `Host` 头不被允许（DNS rebinding 保护） |
| 500 | `-32603` | 服务端内部错误 |

其他实现细节：请求体上限 4 MB；CORS 只对回环来源的 `Origin` 放行，并暴露 `mcp-session-id`、`mcp-protocol-version`；Bearer 比对使用 `timingSafeEqual` 等长常量时间比较。

---

## 10. 命令行选项

| 选项 | 说明 | 环境变量 |
| --- | --- | --- |
| `--http` | 启用 Streamable HTTP 传输 | — |
| `--port <n>` | 监听端口，默认 `3200`（非 1–65535 整数直接报错） | `SANDBOX_MCP_PORT` |
| `--host <ip>` | 监听地址，默认 `127.0.0.1` | `SANDBOX_MCP_HOST` |
| `--path <p>` | MCP 端点路径，默认 `/mcp`（必须以 `/` 开头） | `SANDBOX_MCP_PATH` |
| `--token <t>` | Bearer Token 鉴权 | `SANDBOX_MCP_TOKEN` |
| `--stateless` | 无状态模式 | — |
| `--json-response` | 用 `application/json` 直接响应，而非 SSE 流 | — |
| `-h`, `--help` | 显示用法 | — |

选项支持 `--port=3200` 内联写法；未知参数或缺值会以退出码 `2` 报错。端口被占用（`EADDRINUSE`）与无权限（`EACCES`）有专门的中文错误提示。

---

## 11. 自检与运维脚本

```bash
npm install
npm run selftest        # stdio 自检
npm run test:http       # HTTP 自检（握手 + 列工具 + 调工具）
```

`scripts/selftest.mjs` 用官方 MCP SDK 客户端通过 stdio 连上服务端，校验：工具数量 = 19 且名称与 Python 版一致；每个工具的 `inputSchema`；`sandbox_self_info` / `list_workspace` / `get_task_result` 只读调用；`save_to_workspace` → `read_text_file` 中文往返；`run_background_command` → `get_task_result` 轮询；GBK 文件解码回退；`run_command` 的 UTF-8 与空输出文案。

自检**只调用只读或无害工具**，不会触碰 `sandbox_restart_self`、`kill_process`、`service_control`、`reg_set`。

```powershell
.\scripts\serve-http.ps1              # 启动（幂等，已在跑只报告）
.\scripts\serve-http.ps1 -Status      # 状态 / 活跃会话 / PID
.\scripts\serve-http.ps1 -Stop        # 停止
.\scripts\serve-http.ps1 -Install     # 注册当前用户开机自启（免管理员）
.\scripts\add-mcp.ps1 -Mode Http      # 自动写入客户端配置

node scripts/test-http.mjs http://127.0.0.1:3200/mcp
```

---

## 12. 与 Python 版的差异

| 项 | Python 版 | 本 Node 版 | 影响 |
| --- | --- | --- | --- |
| 传输 | stdio | stdio（另可选 HTTP） | HTTP 为新增能力 |
| 工具名 / 入参 / 默认值 / 返回文案 | — | 完全对齐 | 无 |
| `save_to_workspace` 换行 | `Path.write_text` 将 `\n` 转 CRLF | 按传入内容原样写（LF 保持 LF） | 写出的文件换行符可能不同 |
| `record_lesson` 时间戳 | `datetime.now().isoformat()` | 本地 ISO + 6 位微秒 | 格式一致 |
| `read_text_file` 换行 | universal newlines（CRLF→LF） | 同样转换 | 无 |
| 超时处理 | 仅杀直接子进程 | 杀整棵进程树 | Node 版更干净 |
| 后台任务输出 | 可能混入 `#< CLIXML` 进度噪声 | 已清理 | Node 版更干净 |
| 未知工具名报错文案 | FastMCP 默认 | MCP SDK 默认 | 仅提示语不同 |
| `reg_set` 的 `-Type` 参数 | 原样透传 | 原样透传（保持 parity，未擅自修正） | 两者行为一致，见 [§15](#15-已知限制) |

---

## 13. 安全说明

- 本包**不含**远程下载、`Start-Process` 自启、外部回连或凭证上报代码；`bin/cli.js` 也不读取任何外部配置。
- 能力边界就是「在本机执行 PowerShell + 读写文件」。请仅在你有权限、可信的环境中使用。
- **破坏性工具**：`sandbox_restart_self`（重启整机）、`kill_process`、`service_control`、`reg_set`，以及任意通过 `run_command` / `run_background_command` 下达的命令。按需授权，建议在客户端侧加人工确认。
- **注入面**：`reg_query`、`reg_set`、`kill_process`、`service_control`、`ping` 等工具把参数拼接进 PowerShell 命令字符串。含单引号、分号或反引号的参数值可能改变命令语义，请勿把不可信输入直接透传。
- **HTTP 模式默认值**（因为本服务能执行 PowerShell，不能裸奔）：只监听回环地址、校验 `Host` 头防 DNS rebinding、可选 Bearer Token。**不要**把 `--host 0.0.0.0` 与空 Token 一起使用；确需对外暴露时必须设 `--token` 并配合防火墙限制来源。监听非回环地址时启动日志会打出显式警告。
- stdio 模式本身不监听任何端口。

---

## 14. 目录结构

```
SuperAgent_npx/
├─ bin/cli.js                  # npx 入口：参数解析 + stdio/HTTP 分发
├─ src/server.js               # 19 个工具注册 + McpServer
├─ src/http.js                 # Streamable HTTP 传输层（会话、鉴权、Host 校验）
├─ src/lib/ps.js               # PowerShell 执行层（UTF-8 / 非交互 / 超时 / 进程树）
├─ src/lib/paths.js            # 工作目录与 PowerShell 路径常量
├─ src/lib/tasks.js            # 后台任务内存表
├─ src/lib/textfile.js         # UTF-8 → GBK → GB18030 解码回退
├─ scripts/selftest.mjs        # stdio 自检
├─ scripts/test-http.mjs       # HTTP 自检
├─ scripts/serve-http.ps1      # HTTP 常驻服务管理
├─ scripts/add-mcp.ps1         # 客户端配置写入
├─ examples/                   # MCP 客户端配置样例
├─ README.md                   # 项目主 README
├─ README.zh-CN.md             # 本文档
└─ README.en-US.md             # English documentation
```

发布产物由 `package.json` 的 `files` 字段控制，只包含 `bin`、`src`、`README.md`。`scripts/`、`examples/` 与这两份文档不会进入 npm 包。

---

## 15. 已知限制

1. **仅限 Windows**：所有系统类工具都建立在 PowerShell 之上，非 Windows 平台无法使用。
2. **`reg_set` 的 `-Type`**：实现直接透传为 `Set-ItemProperty ... -Type <reg_type>`，而 `Set-ItemProperty` 本身并不接受 `-Type` 参数，因此指定非默认类型时可能报错。此处刻意保持与 Python 版一致的原始行为，未擅自改用 `New-ItemProperty`；如遇失败，请改用 `run_command` 自行下发注册表命令。
3. **后台任务不持久化**：任务表在内存中，服务重启后旧 `task_id` 一律 `not_found`。
4. **`--json-response` 与 SSE**：部分客户端强依赖 SSE 流，切换 JSON 直响应前先确认客户端兼容。
5. **前台超时 60 秒**：长任务请改用 `run_background_command`，超时会连带杀掉整棵进程树。
6. **`read_text_file` 不分块**：整文件读入内存，超大文件请走 `run_command` 做流式处理。
7. **工具清单以源码为准**：本文档的工具与参数取自 `src/server.js`，改动后请运行 `npm run selftest` 校验，并同步更新本文档与英文版。
