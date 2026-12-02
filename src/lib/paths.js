/**
 * 路径与工作目录常量（对齐 Python 版 agent_mcp_v1.py）
 *  - WORK_DIR = <用户主目录>/Desktop/SandboxWorkspace
 *  - LOG_DIR  = WORK_DIR/logs
 */
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

export const WORK_DIR = path.join(os.homedir(), 'Desktop', 'SandboxWorkspace');
export const LOG_DIR = path.join(WORK_DIR, 'logs');

const SYSTEM_POWERSHELL = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';

/** 系统自带 powershell.exe 不存在时（非 C: 安装等）回退到 PATH 上的 powershell */
export const POWERSHELL_PATH = fs.existsSync(SYSTEM_POWERSHELL) ? SYSTEM_POWERSHELL : 'powershell.exe';

/** 确保工作目录与日志目录存在（Python 版在 import 期即创建） */
export function ensureWorkspace() {
  fs.mkdirSync(LOG_DIR, { recursive: true });
}