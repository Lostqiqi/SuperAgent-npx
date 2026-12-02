/**
 * Streamable HTTP 端到端自测：握手 -> 列工具 -> 调工具 -> 关闭
 * 用法: node scripts/test-http.mjs [url]
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const url = new URL(process.argv[2] ?? 'http://127.0.0.1:3200/mcp');

const transport = new StreamableHTTPClientTransport(url, {
  requestInit: {
    headers: process.env.SANDBOX_MCP_TOKEN
      ? { authorization: `Bearer ${process.env.SANDBOX_MCP_TOKEN}` }
      : {},
  },
});

const client = new Client({ name: 'http-selftest', version: '1.0.0' });

try {
  await client.connect(transport);
  console.log('✓ 握手成功');
  console.log('  sessionId :', transport.sessionId ?? '(无状态)');
  console.log('  server    :', JSON.stringify(client.getServerVersion()));

  const { tools } = await client.listTools();
  console.log(`✓ listTools -> ${tools.length} 个工具`);
  console.log('  前 5 个:', tools.slice(0, 5).map((t) => t.name).join(', '));

  const info = await client.callTool({ name: 'sandbox_self_info', arguments: {} });
  const text = (info.content ?? []).map((c) => c.text ?? '').join('\n');
  console.log('✓ callTool sandbox_self_info ->');
  console.log(text.split('\n').slice(0, 8).map((l) => '    ' + l).join('\n'));

  await client.close();
  console.log('✓ 已关闭');
} catch (err) {
  console.error('✗ 失败:', err?.stack ?? err);
  process.exit(1);
}