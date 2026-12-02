# Win11 Sandbox MCP Server (Node / npx build)

> English documentation | [中文文档](README.md)

| Field | Value |
| --- | --- |
| npm package | `@win11-sandbox-agent/mcp` |
| Binary name | `win11-sandbox-agent` |
| Version | `3.2.0` |
| MCP `serverInfo.name` | `Win11 Sandbox Internal Agent` |
| Tool count | **19** |
| Transport | stdio (JSON-RPC 2.0, default) / Streamable HTTP (opt-in via `--http`) |
| Requirements | Windows only (`"os": ["win32"]`), Node.js >= 18 |
| License | MIT |

This project ports the **19 sandbox tools** from the Python original `agent_mcp_v1.py` (FastMCP) to Node.js, exposing them as a standard MCP server that can be launched with `npx` with **no Python dependency**.

The port targets exact parity with the Python original in **tool names, input parameters, default values, and return strings**; see [§12](#12-differences-vs-the-python-build) for the delta. This is a from-scratch implementation containing **no remote download, auto-start, callback, or credential-exfiltration code**.

---

## Table of contents

1. [Capability overview](#1-capability-overview)
2. [Requirements and dependencies](#2-requirements-and-dependencies)
3. [Install and run](#3-install-and-run)
4. [Client configuration](#4-client-configuration)
5. [Tool reference table](#5-tool-reference-table)
6. [Tool details](#6-tool-details)
7. [Execution layer semantics](#7-execution-layer-semantics)
8. [Background task state machine](#8-background-task-state-machine)
9. [Streamable HTTP transport](#9-streamable-http-transport)
10. [Command line options](#10-command-line-options)
11. [Self test and operations scripts](#11-self-test-and-operations-scripts)
12. [Differences vs the Python build](#12-differences-vs-the-python-build)
13. [Security](#13-security)
14. [Project layout](#14-project-layout)
15. [Known limitations](#15-known-limitations)

---

## 1. Capability overview

The server exposes 19 tools across six capability groups:

| Domain | Tools |
| --- | --- |
| Sandbox self state | `sandbox_self_info`, `sandbox_restart_self` |
| Local files | `list_workspace`, `save_to_workspace`, `read_text_file`, `read_image` |
| Command execution | `run_command`, `run_background_command`, `get_task_result` |
| System management | `reg_query`, `reg_set`, `list_processes`, `kill_process`, `service_control` |
| Network | `network_info`, `ping` |
| Learning and logs | `explain_command`, `record_lesson`, `view_logs` |

The server-level `instructions` string visible to clients:
> Win11 sandbox internal agent (Node port): command execution, file read/write, registry, process/service, network, lesson logs, image reading — 19 tools in total.

**Workspace**: `%USERPROFILE%\Desktop\SandboxWorkspace`, logs under `...\SandboxWorkspace\logs`. Both are created automatically at server startup.

---

## 2. Requirements and dependencies

| Item | Requirement |
| --- | --- |
| OS | Windows (hard dependency on PowerShell; `package.json` declares `os: ["win32"]`) |
| Node.js | **>= 18** (developed and verified against v20.20.2) |
| PowerShell | Prefers `C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`; falls back to `powershell.exe` on PATH when that file is absent (e.g. Windows installed on another drive) |
| Runtime deps | `@modelcontextprotocol/sdk` ^1.32.2, `zod` ^3.25.76, `iconv-lite` ^0.7.3 |

`iconv-lite` exists specifically for the Chinese encoding fallback described in [§7](#7-execution-layer-semantics) and must not be dropped — it is what prevents mojibake on Chinese-locale Windows.

---

## 3. Install and run

```bash
# Run from npm without installing (uses the npm package name)
npx -y @win11-sandbox-agent/mcp

# Run straight from a local directory (works before publishing too)
npx -y E:\Project\SuperAgent_npx

# Run inside the project
npm install
npm start            # stdio
npm run start:http   # switch to HTTP on 127.0.0.1:3200
```

> Note: `@win11-sandbox-agent/mcp` is the **npm package name** used by `npx` to fetch the package; `win11-sandbox-agent` is the **bin name** used once the package is installed globally. Examples in this repository show both forms — pick whichever matches your distribution method.

The startup banner is always written to **stderr**:

```
Starting Win11 Sandbox Internal Agent v3.2.0 (Node v20.20.2, 19 tools)...
```

stdout carries JSON-RPC only. Never write logs to stdout, or the protocol stream gets corrupted.

---

## 4. Client configuration

`mcpServers` blocks for Claude Desktop / Cursor / Cherry Studio and similar clients:

**① npx (published)**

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

**② When a client on Windows cannot resolve `npx` (command not found / does not resolve `.cmd`), wrap it in cmd**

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

**③ Unpublished — point at the local directory**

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

Ready-made files live in `examples/`: `mcp-npx.json`, `mcp-npx-windows-cmd.json`, `mcp-local-dir.json`.

**④ Streamable HTTP (long-lived, shared across clients)**

```jsonc
// Claude Desktop: type is streamableHttp
{ "mcpServers": { "win11-sandbox-agent": {
    "type": "streamableHttp", "url": "http://127.0.0.1:3200/mcp" } } }

// Claude Code: type is http
{ "mcpServers": { "win11-sandbox-agent": {
    "type": "http", "url": "http://127.0.0.1:3200/mcp" } } }
```

Cherry Studio: Settings → MCP Servers → Add → server type **Streamable HTTP**, then paste the endpoint URL.

---

## 5. Tool reference table

`*` marks an optional parameter; `?` shows its default value.

| # | Tool | Inputs | Returns | Destructive |
| --- | --- | --- | --- | --- |
| 1 | `sandbox_self_info` | — | System info JSON | No |
| 2 | `sandbox_restart_self` | — | Restart command dispatched | ⚠️ Yes |
| 3 | `list_workspace` | `path*` | Listing text | No |
| 4 | `save_to_workspace` | `filename`, `content` | Absolute path written | Overwrites same name |
| 5 | `run_command` | `command`, `timeout*`=60 | stdout text | Command-dependent |
| 6 | `run_background_command` | `command`, `timeout*`=600 | `{"task_id":"<uuid>"}` | Command-dependent |
| 7 | `get_task_result` | `task_id` | Task status JSON | No |
| 8 | `reg_query` | `key_path`, `value_name*` | Registry value / whole key JSON | No |
| 9 | `reg_set` | `key_path`, `value_name`, `value`, `reg_type*`=String | Command output | ⚠️ Yes |
| 10 | `list_processes` | — | Process table, sorted by memory desc | No |
| 11 | `kill_process` | `pid_or_name` | Command output | ⚠️ Yes |
| 12 | `service_control` | `service_name`, `action` | Command output | ⚠️ Yes |
| 13 | `network_info` | — | IP configuration listing | No |
| 14 | `ping` | `host`, `count*`=4 | ping output | No |
| 15 | `explain_command` | `command` | Help and examples | No |
| 16 | `record_lesson` | `topic`, `note` | Log file path | Appends |
| 17 | `view_logs` | `date*` | Recent log excerpts | No |
| 18 | `read_text_file` | `filepath` | File text | No |
| 19 | `read_image` | `filepath` | MCP image content | No |

---

## 6. Tool details

### 6.1 Sandbox self state

**`sandbox_self_info`** — no inputs. Runs a PowerShell snippet and returns JSON:

```json
{
  "ComputerName": "...", "UserName": "...", "OSVersion": "...",
  "TotalMemoryGB": 31.9, "C_DiskFreeGB": 128.4, "Uptime": "2d 03h 17m"
}
```

`Get-ComputerInfo` inside the snippet is slow and dominates this tool's latency.

**`sandbox_restart_self`** — no inputs. Runs `Restart-Computer -Force` and returns `已发送重启指令，沙盒将在数秒后关闭` ("restart command sent; the sandbox will shut down in a few seconds"). **The current session is always lost** — confirm before calling.

### 6.2 Local files

**`list_workspace`** — `path` (optional sub-path relative to the workspace root; empty means the root). Output is sorted by name case-insensitively, one entry per line:

```
[12.4 KB] notes.md
[<DIR>] reports
```

Directories show `<DIR>`, files show KB with one decimal; an empty directory returns `(空目录)`; a missing path returns `错误: 路径不存在 -> <absolute path>`.

**`save_to_workspace`** — `filename` (may include sub-paths), `content`. Writes UTF-8 into the workspace, creating missing intermediate directories, and returns `已保存: <absolute path>`. **Content is written verbatim** — LF in means LF out (the Python build converted it to CRLF). A same-named file is overwritten with no second confirmation.

**`read_text_file`** — `filepath` (**absolute path**). Decoding order is UTF-8 → GBK → GB18030, with newlines normalised to LF and BOM stripped. For a `.json` extension it attempts `JSON.parse` and re-emits with 2-space indent, falling back to raw text on parse failure. Missing files return `文件不存在: <path>`.

**`read_image`** — `filepath` (**absolute path**). Returns a Base64 MCP `image` content block. Supported: `png`, `jpg`, `jpeg`, `gif`, `webp`, `bmp`. Other extensions return `不支持格式: .<ext>`.

### 6.3 Command execution

**`run_command`** — `command`, `timeout` (optional, default **60** seconds). Runs PowerShell in the foreground with UTF-8 output enforced. Return strings have deterministic shapes:

| Case | Return |
| --- | --- |
| stdout present | Trimmed stdout |
| No output, exit code 0 | `Command executed successfully (no output).` |
| stderr present and exit code non-zero | `Error: <stderr>\nOutput: <stdout>` |
| Timeout | `超时 (> 60s)，请使用 run_background_command` |
| Child process failed to spawn | `执行出错: <reason>` |

**`run_background_command`** — `command`, `timeout` (optional, default **600** seconds). Returns `{"task_id":"<uuid>"}` immediately without blocking. stdout and stderr are collected together, and `$ProgressPreference = "SilentlyContinue"` plus CLIXML scrubbing keep progress records out of the result.

**`get_task_result`** — `task_id`. Returns a `{"status":"..."}` JSON object whose extra fields depend on the state — see [§8](#8-background-task-state-machine).

### 6.4 System management

**`reg_query`** — `key_path` (e.g. `HKCU:\Software\Foo`), `value_name` (optional; empty returns the whole key via `ConvertTo-Json`).

**`reg_set`** — `key_path`, `value_name`, `value`, `reg_type` (default `String`; also `DWord`, `ExpandString`, etc.).

**`list_processes`** — no inputs; lists `Name` / `Id` / `Mem(MB)` sorted by memory usage descending.

**`kill_process`** — `pid_or_name`. A purely numeric string is treated as a PID (`Stop-Process -Id`), anything else as a process name (`Stop-Process -Name`); both use `-Force`.

**`service_control`** — `service_name`, `action`. The action is normalised to one uppercase letter followed by lowercase, and only `Start` / `Stop` / `Restart` are accepted; anything else returns `无效操作: <action>`.

### 6.5 Network

**`network_info`** — no inputs; runs `Get-NetIPConfiguration | Format-List`.

**`ping`** — `host`, `count` (default 4); runs `ping <host> -n <count>`.

### 6.6 Learning and logs

**`explain_command`** — `command` (a cmdlet name); runs `Get-Help <command> -Examples`.

**`record_lesson`** — `topic` (used in the file name), `note`. Appends `[<local ISO timestamp>] <note>\n` to `<LOG_DIR>\<YYYY-MM-DD>_<topic>.log` and returns `已记录: <path>`.

**`view_logs`** — `date` (optional `YYYY-MM-DD` prefix; empty means all). Takes the most recent **20** `.log` files in reverse filename order, keeps the **last 300 characters** of each, and joins them with blank lines; returns `无日志` when nothing matches.

---

## 7. Execution layer semantics

This layer is what makes the server reliable on Windows, and it is the main deviation from a naive implementation:

- **Command passing**: uses `-EncodedCommand` (script encoded as UTF-16LE then Base64) instead of `-Command`. Script semantics are identical, but the Windows command-line quoting and Chinese-escaping traps disappear entirely.
- **Forced UTF-8**: prefixes `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8;` and decodes child output incrementally as UTF-8, so multi-byte characters split across chunks are never truncated.
- **Non-interactive guards**: injects `CI`, `NPM_CONFIG_YES`, `PIP_NO_INPUT`, `GIT_TERMINAL_PROMPT=0`, `YARN_NON_INTERACTIVE`, `PNPM_SKIP_UPDATE_CHECK`, `FORCE_COLOR=0` and more, eliminating interactive hangs from package managers and Git.
- **Hidden window, no stdin**: `windowsHide: true` (equivalent to `CREATE_NO_WINDOW`) and `stdio[0] = "ignore"` (equivalent to `DEVNULL`), so no console window pops up and nothing waits for input.
- **Timeout reclamation**: on expiry it sends `SIGKILL`, then `taskkill /PID <pid> /T /F` to reap the **entire process tree**. Commands like `npm install` that spawn grandchildren leave no orphans (the Python build only killed the direct child).
- **Text decoding fallback**: `read_text_file` and `view_logs` use a three-tier fallback — strict UTF-8, then GBK (adopted when no replacement character appears), then GB18030 — normalising CRLF/CR to LF and stripping BOM.
- **JSON-RPC purity**: all logs and banners go to `stderr` only.
- **Error containment**: every tool is wrapped in `guarded()`, so an internal throw becomes the text `执行出错: <message>` instead of crashing the server.

---

## 8. Background task state machine

Values of `status` returned by `get_task_result`:

| status | Meaning | Extra fields |
| --- | --- | --- |
| `running` | Still executing | — |
| `completed` | Finished normally | `stdout` (CLIXML scrubbed), `code` (exit code) |
| `timeout` | Killed after `timeout` seconds | `error` (`超过 <n>s`) |
| `error` | Spawn or runtime failure | `error` (exception message) |
| `not_found` | Unknown task ID | — |

The task table is an **in-process in-memory `Map`**, never persisted: it is wiped on server restart and never written to disk while the process lives. `not_found` most often means the client is talking to a different server instance.

---

## 9. Streamable HTTP transport

stdio is the default transport. Add `--http` explicitly when you need a long-lived process, multiple shared clients, or cross-machine access.

```powershell
node bin/cli.js --http                                      # 127.0.0.1:3200, endpoint /mcp
node bin/cli.js --http --port 3200 --path /mcp --token ***  # explicit port/path/auth
node bin/cli.js --http --stateless                          # stateless mode
```

Endpoints once running:

| Item | Value |
| --- | --- |
| MCP endpoint | `http://127.0.0.1:3200/mcp` |
| Health check | `http://127.0.0.1:3200/health` |
| Protocol version | `2025-06-18` (also compatible with `2025-03-26`) |

`/health` returns:

```json
{
  "status": "ok", "name": "Win11 Sandbox Internal Agent", "version": "3.2.0",
  "tools": 19, "transport": "streamable-http", "stateless": false,
  "activeSessions": 0, "endpoint": "/mcp"
}
```

**Session model**

- Stateful (default): an `initialize` request creates a `sessionId` returned in the `mcp-session-id` response header; subsequent POST / GET (SSE stream) / DELETE must carry that header. **Each session owns its own `McpServer` instance**, so multiple clients never share state.
- Stateless (`--stateless`): every request gets a one-shot transport with no session, so `GET` / `DELETE` are unsupported (405).

**Error response conventions**

| HTTP | JSON-RPC code | Scenario |
| --- | --- | --- |
| 400 | `-32700` | Empty body / JSON parse failure |
| 400 | `-32000` | Missing `Mcp-Session-Id` (only `initialize` may create a session) / invalid session on GET-DELETE |
| 401 | `-32001` | Bearer Token missing or wrong (includes `WWW-Authenticate`) |
| 404 | `-32601` | Unknown path |
| 404 | `-32001` | Session does not exist or expired |
| 405 | `-32000` | GET / DELETE while stateless |
| 421 | `-32600` | Disallowed `Host` header (DNS rebinding protection) |
| 500 | `-32603` | Internal server error |

Other implementation details: request bodies are capped at 4 MB; CORS only echoes loopback `Origin` values and exposes `mcp-session-id` and `mcp-protocol-version`; Bearer comparison uses equal-length constant-time comparison via `timingSafeEqual`.

---

## 10. Command line options

| Option | Description | Environment variable |
| --- | --- | --- |
| `--http` | Enable Streamable HTTP transport | — |
| `--port <n>` | Listen port, default `3200` (integers outside 1–65535 error out) | `SANDBOX_MCP_PORT` |
| `--host <ip>` | Bind address, default `127.0.0.1` | `SANDBOX_MCP_HOST` |
| `--path <p>` | MCP endpoint path, default `/mcp` (must start with `/`) | `SANDBOX_MCP_PATH` |
| `--token <t>` | Bearer Token authentication | `SANDBOX_MCP_TOKEN` |
| `--stateless` | Stateless mode | — |
| `--json-response` | Respond with `application/json` instead of an SSE stream | — |
| `-h`, `--help` | Show usage | — |

Inline forms such as `--port=3200` are supported; unknown options or missing values exit with code `2`. `EADDRINUSE` and `EACCES` produce dedicated Chinese error messages.

---

## 11. Self test and operations scripts

```bash
npm install
npm run selftest        # stdio self test
npm run test:http       # HTTP self test (handshake + list tools + call tool)
```

`scripts/selftest.mjs` connects over stdio with the official MCP SDK client and verifies: tool count = 19 with names matching the Python build; every tool's `inputSchema`; read-only calls to `sandbox_self_info` / `list_workspace` / `get_task_result`; a Chinese round-trip through `save_to_workspace` → `read_text_file`; `run_background_command` → `get_task_result` polling; GBK file decoding fallback; and `run_command`'s UTF-8 and empty-output strings.

The self test **only calls read-only or harmless tools** and never touches `sandbox_restart_self`, `kill_process`, `service_control`, or `reg_set`.

```powershell
.\scripts\serve-http.ps1              # start (idempotent; reports if already running)
.\scripts\serve-http.ps1 -Status      # status / active sessions / PID
.\scripts\serve-http.ps1 -Stop        # stop
.\scripts\serve-http.ps1 -Install     # register per-user autostart (no admin required)
.\scripts\add-mcp.ps1 -Mode Http      # write client configuration automatically

node scripts/test-http.mjs http://127.0.0.1:3200/mcp
```

---

## 12. Differences vs the Python build

| Aspect | Python build | This Node build | Impact |
| --- | --- | --- | --- |
| Transport | stdio | stdio (plus optional HTTP) | HTTP is a new capability |
| Tool names / inputs / defaults / return strings | — | Exact parity | None |
| `save_to_workspace` newlines | `Path.write_text` converts `\n` to CRLF | Written verbatim (LF stays LF) | Line endings in written files may differ |
| `record_lesson` timestamp | `datetime.now().isoformat()` | Local ISO plus 6-digit microseconds | Format matches |
| `read_text_file` newlines | universal newlines (CRLF→LF) | Same conversion | None |
| Timeout handling | Kills the direct child only | Kills the whole process tree | Node build is cleaner |
| Background task output | May contain `#< CLIXML` progress noise | Scrubbed | Node build is cleaner |
| Unknown tool name error text | FastMCP default | MCP SDK default | Wording only |
| `reg_set` `-Type` argument | Passed through verbatim | Passed through verbatim (parity kept, not silently fixed) | Behaviour identical; see [§15](#15-known-limitations) |

---

## 13. Security

- This package contains **no** remote download, `Start-Process` autostart, callback, or credential-exfiltration code; `bin/cli.js` also reads no external configuration.
- The capability boundary is exactly "execute PowerShell and read/write files on this machine". Use it only in environments you are authorised to control and that you trust.
- **Destructive tools**: `sandbox_restart_self` (reboots the machine), `kill_process`, `service_control`, `reg_set`, plus anything you route through `run_command` / `run_background_command`. Gate them as needed and consider requiring human confirmation on the client side.
- **Injection surface**: `reg_query`, `reg_set`, `kill_process`, `service_control` and `ping` interpolate arguments into PowerShell command strings. Values containing single quotes, semicolons or backticks can change command semantics — never pass untrusted input straight through.
- **HTTP mode defaults** (this server executes PowerShell, so it must not run naked): loopback-only binding, `Host` header validation against DNS rebinding, optional Bearer Token. **Never** combine `--host 0.0.0.0` with an empty token; if external exposure is genuinely required, set `--token` and restrict sources at the firewall. Binding to a non-loopback address prints an explicit startup warning.
- stdio mode listens on no port at all.

---

## 14. Project layout

```
SuperAgent_npx/
├─ bin/cli.js                  # npx entry: arg parsing + stdio/HTTP dispatch
├─ src/server.js               # 19 tool registrations + McpServer
├─ src/http.js                 # Streamable HTTP transport (sessions, auth, Host checks)
├─ src/lib/ps.js               # PowerShell execution layer (UTF-8 / non-interactive / timeout / process tree)
├─ src/lib/paths.js            # Workspace and PowerShell path constants
├─ src/lib/tasks.js            # In-memory background task table
├─ src/lib/textfile.js         # UTF-8 → GBK → GB18030 decoding fallback
├─ scripts/selftest.mjs        # stdio self test
├─ scripts/test-http.mjs       # HTTP self test
├─ scripts/serve-http.ps1      # HTTP long-lived service manager
├─ scripts/add-mcp.ps1         # Client configuration writer
├─ examples/                   # MCP client configuration samples
├─ README.md                   # Primary project README
├─ README.zh-CN.md             # Chinese documentation
└─ README.en-US.md             # This document
```

Published contents are controlled by the `files` field of `package.json` and include only `bin`, `src` and `README.md`. `scripts/`, `examples/` and these two documents are excluded from the npm package.

---

## 15. Known limitations

1. **Windows only**: every system-level tool is built on PowerShell and cannot work on other platforms.
2. **`reg_set` `-Type`**: the implementation emits `Set-ItemProperty ... -Type <reg_type>`, but `Set-ItemProperty` does not actually accept `-Type`, so non-default types may fail. The original Python behaviour is deliberately preserved rather than silently switching to `New-ItemProperty`; if you hit this, issue the registry command yourself through `run_command`.
3. **Background tasks are not persisted**: the table lives in memory, so old `task_id` values return `not_found` after a restart.
4. **`--json-response` vs SSE**: some clients depend on an SSE stream — confirm compatibility before switching to direct JSON responses.
5. **Foreground timeout is 60 seconds**: use `run_background_command` for long jobs; note that timeout kills the entire process tree.
6. **`read_text_file` does not chunk**: the whole file is read into memory — stream very large files through `run_command` instead.
7. **Source is authoritative for the tool list**: the tools and parameters documented here come from `src/server.js`. After changing them, run `npm run selftest` to validate and update both this document and the Chinese one.
