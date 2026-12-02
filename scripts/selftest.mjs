/**
 * 自检脚本：用官方 MCP SDK 客户端通过 stdio 连上本服务端，
 * 校验工具数量 / 名称 / 入参 schema，并跑若干只读工具。
 * 用法：npm run selftest
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const cliPath = path.join(here, '..', 'bin', 'cli.js');

const EXPECTED = [
  'sandbox_self_info',
  'sandbox_restart_self',
  'list_workspace',
  'save_to_workspace',
  'run_command',
  'run_background_command',
  'get_task_result',
  'reg_query',
  'reg_set',
  'list_processes',
  'kill_process',
  'service_control',
  'network_info',
  'ping',
  'explain_command',
  'record_lesson',
  'view_logs',
  'read_text_file',
  'read_image',
];

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [cliPath],
  stderr: 'inherit',
});

const client = new Client({ name: 'win11-sandbox-selftest', version: '1.0.0' });
await client.connect(transport);

const { tools } = await client.listTools();
const names = tools.map((t) => t.name);

console.log(`\n[tools] 数量 = ${tools.length}`);
console.log(`[tools] 名称 = ${names.join(', ')}`);

let failed = 0;
const check = (label, ok, extra = '') => {
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${extra ? ' -> ' + extra : ''}`);
  if (!ok) failed += 1;
};

console.log('\n[schema]');
for (const name of EXPECTED) {
  const tool = tools.find((t) => t.name === name);
  check(name, Boolean(tool), tool ? JSON.stringify(tool.inputSchema?.properties ?? {}) : 'MISSING');
}
check('总数等于 19', tools.length === EXPECTED.length, `实际 ${tools.length}`);
check('无多余工具', names.every((n) => EXPECTED.includes(n)));

const callText = async (name, args = {}) => {
  const res = await client.callTool({ name, arguments: args });
  return (res.content ?? []).map((c) => (c.type === 'text' ? c.text : `<${c.type}>`)).join('\n');
};

console.log('\n[只读调用]');
const info = await callText('sandbox_self_info');
check('sandbox_self_info 返回 JSON', info.trim().startsWith('{'), info.split('\n')[0]?.slice(0, 120));

const ws = await callText('list_workspace');
check('list_workspace 有输出', ws.length > 0, ws.split('\n')[0]?.slice(0, 120));

const nf = await callText('get_task_result', { task_id: 'not-exist' });
check('get_task_result 未知 id', nf.includes('not_found'), nf);

console.log('\n[读写往返]');
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const fname = `selftest_${stamp}.txt`;
const payload = '中文测试 UTF-8 ✓\nline2';
const saved = await callText('save_to_workspace', { filename: fname, content: payload });
check('save_to_workspace', saved.startsWith('已保存'), saved);
const back = await callText('read_text_file', { filepath: path.join(process.env.USERPROFILE ?? '', 'Desktop', 'SandboxWorkspace', fname) });
check('read_text_file 往返一致', back === payload, JSON.stringify(back));

console.log('\n[后台任务]');
const bg = await callText('run_background_command', { command: 'Start-Sleep -Seconds 1; Write-Output "bg-ok-中文"', timeout: 60 });
const taskId = JSON.parse(bg).task_id;
check('run_background_command 返回 task_id', Boolean(taskId), taskId);
let polled = '';
for (let i = 0; i < 30; i += 1) {
  await new Promise((r) => setTimeout(r, 300));
  polled = await callText('get_task_result', { task_id: taskId });
  if (!polled.includes('running')) break;
}
check('后台任务完成且中文正确', polled.includes('bg-ok-中文'), polled.replace(/\n/g, ' '));

console.log('\n[GBK 回退]');
const gbkFile = path.join(process.env.TEMP ?? '.', `gbk_${stamp}.txt`);
const gbkCmd = `Set-Content -Path '${gbkFile}' -Value 'GBK测试中文' -Encoding Default`;
await callText('run_command', { command: gbkCmd });
const gbkRead = await callText('read_text_file', { filepath: gbkFile });
check('GBK 文件可读', gbkRead.trim() === 'GBK测试中文', JSON.stringify(gbkRead.trim()));

console.log('\n[run_command 基础]');
const rc = await callText('run_command', { command: 'Write-Output "hello-中文"' });
check('run_command UTF-8', rc.trim() === 'hello-中文', JSON.stringify(rc.trim()));
const empty = await callText('run_command', { command: '$null' });
check('run_command 空输出文案', empty === 'Command executed successfully (no output).', JSON.stringify(empty));

await client.close();

console.log(`\n结果: ${failed === 0 ? '全部通过 ✅' : failed + ' 项失败 ❌'}`);
process.exit(failed === 0 ? 0 : 1);