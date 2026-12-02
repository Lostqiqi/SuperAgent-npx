/**
 * Win11 Sandbox Internal Agent —— Node.js 版 MCP 服务端
 *
 * 由 Python 版 agent_mcp_v1.py（FastMCP）移植而来，逐一对齐 19 个工具的
 * 名称、入参、默认值与返回文案。传输方式：stdio（JSON-RPC 2.0）。
 *
 * 注意：本移植版不含、也不会执行任何远程下载 / 自启动代码。
 */
import fs from 'node:fs';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

import { WORK_DIR, LOG_DIR, ensureWorkspace } from './lib/paths.js';
import { runCommand, runBackgroundCommand } from './lib/ps.js';
import { getTask } from './lib/tasks.js';
import { decodeBufferAuto } from './lib/textfile.js';

export const SERVER_NAME = 'Win11 Sandbox Internal Agent';
export const SERVER_VERSION = '3.2.0';
export const TOOL_COUNT = 19;

/** 统一包装成 MCP 文本结果 */
const textResult = (text) => ({ content: [{ type: 'text', text }] });

/** 兜住工具内部异常，避免整个 server 崩掉 */
function guarded(fn) {
  return async (args) => {
    try {
      return await fn(args ?? {});
    } catch (err) {
      return textResult(`执行出错: ${err?.message ?? err}`);
    }
  };
}

const pad2 = (n) => String(n).padStart(2, '0');

/** 本地时间 ISO 串（对齐 Python datetime.now().isoformat()，保留 6 位微秒） */
function localIsoNow(date = new Date()) {
  return (
    `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}` +
    `T${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}` +
    `.${String(date.getMilliseconds()).padStart(3, '0')}000`
  );
}

/** 本地日期戳，对齐 Python datetime.date.today() 的 YYYY-MM-DD */
function localDateStamp(date = new Date()) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

const IMAGE_MIME = Object.freeze({
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
});

const SANDBOX_INFO_SCRIPT = `
    [PSCustomObject]@{
        ComputerName = $env:COMPUTERNAME
        UserName     = $env:USERNAME
        OSVersion    = (Get-ComputerInfo).OsVersion
        TotalMemoryGB = [math]::Round((Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory / 1GB, 2)
        C_DiskFreeGB  = [math]::Round((Get-PSDrive C).Free / 1GB, 2)
        Uptime       = ((Get-Date) - (Get-CimInstance Win32_OperatingSystem).LastBootUpTime).ToString('dd\\d\\ hh\\h\\ mm\\m')
    } | ConvertTo-Json
    `;

/**
 * 注册全部 19 个工具。
 * @param {McpServer} server
 */
export function registerTools(server) {
  // ---------------------- 1. 沙盒自身状态 ----------------------
  server.registerTool(
    'sandbox_self_info',
    {
      title: '沙盒系统信息 / Sandbox self info',
      description: '获取当前沙盒的系统信息（OS版本、内存、磁盘、用户名）。Get sandbox system info: OS version, memory, disk free, user, uptime.',
      inputSchema: {},
    },
    guarded(async () => textResult(await runCommand(SANDBOX_INFO_SCRIPT))),
  );

  server.registerTool(
    'sandbox_restart_self',
    {
      title: '⚠️ 重启沙盒 / Restart sandbox',
      description: '⚠️ 警告：立即重启当前沙盒（会话将丢失）。WARNING: immediately restarts the sandbox; the current session will be lost.',
      inputSchema: {},
    },
    guarded(async () => {
      await runCommand('Restart-Computer -Force');
      return textResult('已发送重启指令，沙盒将在数秒后关闭');
    }),
  );

  // ---------------------- 2. 本地文件操作 ----------------------
  server.registerTool(
    'list_workspace',
    {
      title: '列出工作目录 / List workspace',
      description: '列出沙盒工作目录下的文件/文件夹。List files/folders in the sandbox workspace directory.',
      inputSchema: {
        path: z.string().optional().default('').describe('相对工作目录的子路径，留空表示工作目录根 / sub path, empty = workspace root'),
      },
    },
    guarded(async ({ path: subPath }) => {
      const target = subPath ? path.join(WORK_DIR, subPath) : WORK_DIR;
      if (!fs.existsSync(target)) return textResult(`错误: 路径不存在 -> ${target}`);
      const names = fs.readdirSync(target).sort((a, b) => {
        const la = a.toLowerCase();
        const lb = b.toLowerCase();
        if (la !== lb) return la < lb ? -1 : 1;
        return a < b ? -1 : a > b ? 1 : 0;
      });
      const items = names.map((name) => {
        const stat = fs.statSync(path.join(target, name));
        const size = stat.isFile() ? `${(stat.size / 1024).toFixed(1)} KB` : '<DIR>';
        return `[${size}] ${name}`;
      });
      return textResult(items.join('\n') || '(空目录)');
    }),
  );

  server.registerTool(
    'save_to_workspace',
    {
      title: '保存到工作目录 / Save to workspace',
      description: '保存文本内容到沙盒工作目录（UTF-8）。Write text content into the sandbox workspace as UTF-8.',
      inputSchema: {
        filename: z.string().describe('文件名（可含子路径）/ file name, may include sub path'),
        content: z.string().describe('要写入的文本 / text content'),
      },
    },
    guarded(async ({ filename, content }) => {
      ensureWorkspace();
      const filePath = path.join(WORK_DIR, filename);
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, content, 'utf8');
      return textResult(`已保存: ${filePath}`);
    }),
  );

  // ---------------------- 3. 命令执行 ----------------------
  server.registerTool(
    'run_command',
    {
      title: '执行 PowerShell 命令 / Run command',
      description: '在当前沙盒中执行 PowerShell 命令（自动注入 UTF-8 输出编码）。Run a PowerShell command in the sandbox with UTF-8 output enforced.',
      inputSchema: {
        command: z.string().describe('PowerShell 命令 / PowerShell command'),
        timeout: z.number().int().positive().optional().default(60).describe('超时秒数，默认 60 / timeout seconds, default 60'),
      },
    },
    guarded(async ({ command, timeout }) => textResult(await runCommand(command, timeout))),
  );

  server.registerTool(
    'run_background_command',
    {
      title: '后台执行命令 / Run background command',
      description: '后台执行耗时命令，返回 task_id（已注入 UTF-8 编码与防挂起变量）。Run a long command in background and return a task_id.',
      inputSchema: {
        command: z.string().describe('PowerShell 命令 / PowerShell command'),
        timeout: z.number().int().positive().optional().default(600).describe('超时秒数，默认 600 / timeout seconds, default 600'),
      },
    },
    guarded(async ({ command, timeout }) => textResult(runBackgroundCommand(command, timeout))),
  );

  server.registerTool(
    'get_task_result',
    {
      title: '查询后台任务结果 / Get task result',
      description: '查询后台任务结果。Poll the result of a background task by task_id.',
      inputSchema: {
        task_id: z.string().describe('run_background_command 返回的 task_id / task id returned earlier'),
      },
    },
    guarded(async ({ task_id }) => textResult(JSON.stringify(getTask(task_id)))),
  );

  // ---------------------- 4. 系统管理 ----------------------
  server.registerTool(
    'reg_query',
    {
      title: '读取注册表 / Registry query',
      description: '读取注册表键值。Read a registry key (all values) or a single value.',
      inputSchema: {
        key_path: z.string().describe("注册表路径，如 HKCU:\\Software\\Foo / registry key path"),
        value_name: z.string().optional().default('').describe('值名称，留空读取整个键 / value name, empty = whole key'),
      },
    },
    guarded(async ({ key_path, value_name }) => {
      if (!value_name) {
        return textResult(await runCommand(`Get-ItemProperty -Path '${key_path}' | ConvertTo-Json`));
      }
      return textResult(
        await runCommand(
          `Get-ItemProperty -Path '${key_path}' -Name '${value_name}' | Select-Object -ExpandProperty ${value_name}`,
        ),
      );
    }),
  );

  server.registerTool(
    'reg_set',
    {
      title: '写入注册表 / Registry set',
      description: '写入注册表。Write a registry value.',
      inputSchema: {
        key_path: z.string().describe('注册表路径 / registry key path'),
        value_name: z.string().describe('值名称 / value name'),
        value: z.string().describe('值内容 / value data'),
        reg_type: z.string().optional().default('String').describe('类型: String/DWord/ExpandString 等 / registry type'),
      },
    },
    guarded(async ({ key_path, value_name, value, reg_type }) =>
      textResult(
        await runCommand(`Set-ItemProperty -Path '${key_path}' -Name '${value_name}' -Value '${value}' -Type ${reg_type}`),
      ),
    ),
  );

  server.registerTool(
    'list_processes',
    {
      title: '列出进程 / List processes',
      description: '列出当前沙盒所有进程。List all processes with memory usage, sorted by memory.',
      inputSchema: {},
    },
    guarded(async () =>
      textResult(
        await runCommand(
          "Get-Process | Select-Object Name, Id, @{N='Mem(MB)';E={[math]::Round($_.WS/1MB,1)}} | Sort Mem -Desc | Format-Table -AutoSize",
        ),
      ),
    ),
  );

  server.registerTool(
    'kill_process',
    {
      title: '结束进程 / Kill process',
      description: '结束进程。Kill a process by PID or by name.',
      inputSchema: {
        pid_or_name: z.string().describe('进程 PID 或进程名 / process id or process name'),
      },
    },
    guarded(async ({ pid_or_name }) => {
      if (/^\d+$/.test(pid_or_name)) {
        return textResult(await runCommand(`Stop-Process -Id ${pid_or_name} -Force`));
      }
      return textResult(await runCommand(`Stop-Process -Name '${pid_or_name}' -Force`));
    }),
  );

  server.registerTool(
    'service_control',
    {
      title: '管理服务 / Service control',
      description: '管理服务 (Start/Stop/Restart)。Start, stop or restart a Windows service.',
      inputSchema: {
        service_name: z.string().describe('服务名 / service name'),
        action: z.string().describe('Start / Stop / Restart'),
      },
    },
    guarded(async ({ service_name, action }) => {
      const act = action.charAt(0).toUpperCase() + action.slice(1).toLowerCase();
      if (!['Start', 'Stop', 'Restart'].includes(act)) return textResult(`无效操作: ${action}`);
      return textResult(await runCommand(`${act}-Service '${service_name}'`));
    }),
  );

  server.registerTool(
    'network_info',
    {
      title: '网络信息 / Network info',
      description: '网络适配器信息。Show network adapter / IP configuration.',
      inputSchema: {},
    },
    guarded(async () => textResult(await runCommand('Get-NetIPConfiguration | Format-List'))),
  );

  server.registerTool(
    'ping',
    {
      title: 'Ping 主机 / Ping host',
      description: '对目标主机执行 ping。Ping a host using the Windows ping command.',
      inputSchema: {
        host: z.string().describe('目标主机 / target host'),
        count: z.number().int().positive().optional().default(4).describe('次数，默认 4 / echo count, default 4'),
      },
    },
    guarded(async ({ host, count }) => textResult(await runCommand(`ping ${host} -n ${count}`))),
  );

  // ---------------------- 5. 学习与日志 ----------------------
  server.registerTool(
    'explain_command',
    {
      title: '解释命令 / Explain command',
      description: '查看 PowerShell 命令的帮助与示例。Show PowerShell help and examples for a command.',
      inputSchema: {
        command: z.string().describe('PowerShell 命令名 / cmdlet name'),
      },
    },
    guarded(async ({ command }) => textResult(await runCommand(`Get-Help ${command} -Examples`))),
  );

  server.registerTool(
    'record_lesson',
    {
      title: '记录学习日志 / Record lesson',
      description: '把学习笔记追加写入日志文件。Append a lesson note to today log file.',
      inputSchema: {
        topic: z.string().describe('主题（用于日志文件名）/ topic used in file name'),
        note: z.string().describe('笔记内容 / note content'),
      },
    },
    guarded(async ({ topic, note }) => {
      ensureWorkspace();
      const logFile = path.join(LOG_DIR, `${localDateStamp()}_${topic}.log`);
      fs.appendFileSync(logFile, `[${localIsoNow()}] ${note}\n`, 'utf8');
      return textResult(`已记录: ${logFile}`);
    }),
  );

  server.registerTool(
    'view_logs',
    {
      title: '查看日志 / View logs',
      description: '查看最近的日志（默认最近 20 个，每个取末尾 300 字符）。Show recent lesson logs (up to 20 files, last 300 chars each).',
      inputSchema: {
        date: z.string().optional().default('').describe('日期前缀 YYYY-MM-DD，留空取全部 / date prefix, empty = all'),
      },
    },
    guarded(async ({ date }) => {
      ensureWorkspace();
      const prefix = date ? `${date}_` : '';
      const files = fs
        .readdirSync(LOG_DIR)
        .filter((name) => name.startsWith(prefix) && name.endsWith('.log'))
        .filter((name) => {
          try {
            return fs.statSync(path.join(LOG_DIR, name)).isFile();
          } catch {
            return false;
          }
        })
        .sort()
        .reverse()
        .slice(0, 20);
      if (files.length === 0) return textResult('无日志');
      const chunks = files.map((name) => {
        const { text } = decodeBufferAuto(fs.readFileSync(path.join(LOG_DIR, name)));
        return text.slice(-300);
      });
      return textResult(chunks.join('\n\n'));
    }),
  );

  // ---------------------- 6. 多模态读取 ----------------------
  server.registerTool(
    'read_text_file',
    {
      title: '读取文本/JSON / Read text file',
      description: '读取文本/JSON文件（自动回退 GBK/GB18030，防止中文报错）。Read text/JSON files with UTF-8 -> GBK -> GB18030 fallback.',
      inputSchema: {
        filepath: z.string().describe('绝对路径 / absolute file path'),
      },
    },
    guarded(async ({ filepath }) => {
      if (!fs.existsSync(filepath)) return textResult(`文件不存在: ${filepath}`);
      const { text } = decodeBufferAuto(fs.readFileSync(filepath));
      if (path.extname(filepath).toLowerCase() === '.json') {
        try {
          return textResult(JSON.stringify(JSON.parse(text), null, 2));
        } catch {
          /* 非法 JSON：原样返回 */
        }
      }
      return textResult(text);
    }),
  );

  server.registerTool(
    'read_image',
    {
      title: '读取图片 / Read image',
      description: '读取图片返回给 AI 分析（png/jpg/jpeg/gif/webp/bmp）。Read an image and return it as MCP image content for the model.',
      inputSchema: {
        filepath: z.string().describe('绝对路径 / absolute image path'),
      },
    },
    guarded(async ({ filepath }) => {
      if (!fs.existsSync(filepath)) return textResult(`文件不存在: ${filepath}`);
      const ext = path.extname(filepath).slice(1).toLowerCase();
      const mimeType = IMAGE_MIME[ext];
      if (!mimeType) return textResult(`不支持格式: .${ext}`);
      const data = fs.readFileSync(filepath).toString('base64');
      return { content: [{ type: 'image', data, mimeType }] };
    }),
  );
}

/** 创建并注册好工具的 McpServer 实例（不连传输层，便于单测） */
export function createServer() {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { instructions: 'Win11 沙盒内置代理（Node 移植版）：命令执行、文件读写、注册表、进程/服务、网络、学习日志、图片读取，共 19 个工具。' },
  );
  registerTools(server);
  return server;
}

/** stdio 启动入口（供 npx / bin/cli.js 调用） */
export async function startServer() {
  ensureWorkspace();
  const server = createServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // ⚠️ 横幅必须走 stderr，否则会污染 MCP 的 stdout JSON-RPC 流
  process.stderr.write(
    `Starting Win11 Sandbox Internal Agent v${SERVER_VERSION} (Node ${process.version}, ${TOOL_COUNT} tools)...\n`,
  );
  return server;
}