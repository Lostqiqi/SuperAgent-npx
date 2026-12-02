/**
 * PowerShell 执行层（对齐 Python 版 run_command / run_background_command）
 *
 * 与 Python 版的等价关系：
 *   [POWERSHELL_PATH, -NoProfile, -NonInteractive, -Command, script]
 *     -> 这里改用 -EncodedCommand(UTF-16LE Base64) 传脚本，彻底规避 Windows
 *        命令行引号/中文转义坑（脚本语义完全一致）
 *   encoding="utf-8", errors="replace"  ->  setEncoding("utf8")
 *   creationflags=CREATE_NO_WINDOW      ->  windowsHide: true
 *   stdin=DEVNULL                       ->  stdio[0] = "ignore"
 *   env=NON_INTERACTIVE_ENV             ->  env: NON_INTERACTIVE_ENV
 */
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { POWERSHELL_PATH } from './paths.js';
import { setTask } from './tasks.js';

/** 非交互式环境变量：杜绝包管理器 / Git 的交互阻塞 */
export const NON_INTERACTIVE_ENV = Object.freeze({
  ...process.env,
  // pip
  PIP_NO_INPUT: '1',
  PIP_DISABLE_PIP_VERSION_CHECK: '1',
  PYTHONUNBUFFERED: '1',
  PYTHONIOENCODING: 'utf-8',
  // npm
  CI: 'true',
  NPM_CONFIG_YES: 'true',
  NPM_CONFIG_FUND: 'false',
  NPM_CONFIG_AUDIT: 'false',
  NPM_CONFIG_PROGRESS: 'false',
  NPM_CONFIG_LOGLEVEL: 'warn',
  // pnpm
  PNPM_SKIP_UPDATE_CHECK: 'true',
  COREPACK_ENABLE_AUTO_PIN: '0',
  PNPM_CONFIRM_MODULES_PURGE: 'false',
  // yarn
  YARN_NON_INTERACTIVE: '1',
  // git & 通用
  GIT_TERMINAL_PROMPT: '0',
  FORCE_COLOR: '0',
  NODE_NO_WARNINGS: '1',
});

/** ★ 强制 PowerShell 子进程使用 UTF-8 输出，避免中文乱码 */
const UTF8_PREFIX =
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ' +
  '$OutputEncoding = [System.Text.Encoding]::UTF8; ';

/**
 * 后台任务：把 stdout 与 stderr 合并后，PowerShell 的进度记录会以 CLIXML 噪声形式
 * 混进结果（Python 原版同样如此）。这里单独关掉进度显示，只影响后台任务。
 */
const NO_PROGRESS_PREFIX = '$ProgressPreference = "SilentlyContinue"; ';

export function buildScript(command, { noProgress = false } = {}) {
  return (noProgress ? NO_PROGRESS_PREFIX : '') + UTF8_PREFIX + command;
}

/** 剥掉 stderr 混入的 CLIXML 进度块（如仍有残留） */
export function stripClixml(text) {
  if (!text.includes('#< CLIXML') && !text.includes('<Objs Version=')) return text;
  return text
    .replace(/#< CLIXML\r?\n/g, '')
    .replace(/<Objs Version="[\d.]+"[^>]*>[\s\S]*?<\/Objs>/g, '')
    .trim();
}

export function toEncodedCommand(script) {
  return Buffer.from(script, 'utf16le').toString('base64');
}

export function psArgs(script) {
  return ['-NoProfile', '-NonInteractive', '-EncodedCommand', toEncodedCommand(script)];
}

/** 启动一个隐藏窗口的 PowerShell 子进程（noProgress=后台任务时关闭进度记录） */
export function startPowerShell(command, { noProgress = false } = {}) {
  return spawn(POWERSHELL_PATH, psArgs(buildScript(command, { noProgress })), {
    windowsHide: true,
    env: NON_INTERACTIVE_ENV,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/** 强杀整棵进程树（npm/pnpm 会派生孙进程，单纯 kill 打不干净） */
function killTree(child) {
  try {
    child.kill('SIGKILL');
  } catch {
    /* ignore */
  }
  if (child.pid) {
    try {
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
    } catch {
      /* ignore */
    }
  }
}

function toSeconds(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * 前台执行 PowerShell 命令，带超时。
 * @returns {Promise<string>} 与 Python 版完全一致的返回文案
 */
export function runCommand(command, timeout = 60) {
  const seconds = toSeconds(timeout, 60);

  return new Promise((resolve) => {
    let child;
    try {
      child = startPowerShell(command);
    } catch (err) {
      resolve(`执行出错: ${err?.message ?? err}`);
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;

    const settle = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };

    const timer = setTimeout(() => {
      killTree(child);
      settle(`超时 (> ${seconds}s)，请使用 run_background_command`);
    }, seconds * 1000);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (err) => settle(`执行出错: ${err?.message ?? err}`));
    child.on('close', (code) => {
      const output = stdout.trim();
      const error = stderr.trim();
      if (error && code !== 0) {
        settle(`Error: ${error}\nOutput: ${output}`);
        return;
      }
      settle(output || 'Command executed successfully (no output).');
    });
  });
}

/**
 * 后台执行耗时命令，立即返回 task_id。
 * @returns {string} JSON: {"task_id":"<uuid>"}
 */
export function runBackgroundCommand(command, timeout = 600) {
  const seconds = toSeconds(timeout, 600);
  const taskId = randomUUID();
  setTask(taskId, { status: 'running' });

  let child;
  try {
    child = startPowerShell(command, { noProgress: true });
  } catch (err) {
    setTask(taskId, { status: 'error', error: String(err?.message ?? err) });
    return JSON.stringify({ task_id: taskId });
  }

  let output = '';
  let timedOut = false;

  const timer = setTimeout(() => {
    timedOut = true;
    killTree(child);
    setTask(taskId, { status: 'timeout', error: `超过 ${seconds}s` });
  }, seconds * 1000);

  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    output += chunk;
  });
  child.stderr.on('data', (chunk) => {
    output += chunk;
  });
  child.on('error', (err) => {
    clearTimeout(timer);
    if (!timedOut) setTask(taskId, { status: 'error', error: String(err?.message ?? err) });
  });
  child.on('close', (code) => {
    clearTimeout(timer);
    if (timedOut) return; // 已标记超时，保留超时结果
    setTask(taskId, { status: 'completed', stdout: stripClixml(output.trim()), code });
  });

  return JSON.stringify({ task_id: taskId });
}
