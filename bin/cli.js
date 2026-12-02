#!/usr/bin/env node
/**
 * npx / bin 入口。
 *
 * 默认：stdio（JSON-RPC over stdin/stdout）—— 供 Claude Desktop / Cherry Studio 等以子进程方式拉起。
 * 可选：Streamable HTTP —— 传 --http 开启，作为常驻服务监听 127.0.0.1。
 *
 * 该文件不读取任何外部配置，也不做远程下载。
 */
import { startServer } from '../src/server.js';

const HELP = `Win11 Sandbox MCP server
用法:
  win11-sandbox-agent                    以 stdio 启动（默认，供 MCP 客户端拉起）
  win11-sandbox-agent --http             以 Streamable HTTP 启动
  win11-sandbox-agent --http --port 3200 --host 127.0.0.1 --path /mcp
  win11-sandbox-agent --http --token *** --stateless
选项:
  --http                 启用 Streamable HTTP 传输
  --port <n>             监听端口（默认 3200，或环境变量 SANDBOX_MCP_PORT）
  --host <ip>            监听地址（默认 127.0.0.1，或环境变量 SANDBOX_MCP_HOST）
  --path <p>             MCP 端点路径（默认 /mcp，或环境变量 SANDBOX_MCP_PATH）
  --stateless            无状态模式（不维护 session）
  --token <t>            Bearer Token 鉴权（或环境变量 SANDBOX_MCP_TOKEN）
  --json-response        用 application/json 直接响应，而非 SSE 流
  -h, --help             显示本帮助
`;

function parseArgs(argv) {
  const opts = {
    http: false,
    host: undefined,
    port: undefined,
    endpoint: undefined,
    stateless: false,
    token: undefined,
    enableJsonResponse: false,
    help: false,
  };

  const needValue = (name, value) => {
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`选项 ${name} 需要一个参数值`);
    }
    return value;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const eq = arg.indexOf('=');
    const name = eq > 0 ? arg.slice(0, eq) : arg;
    const inline = eq > 0 ? arg.slice(eq + 1) : undefined;
    const next = () => (inline !== undefined ? inline : argv[(i += 1)]);

    switch (name) {
      case '--http':
        opts.http = true;
        break;
      case '--port':
        opts.port = needValue('--port', next());
        break;
      case '--host':
        opts.host = needValue('--host', next());
        break;
      case '--path':
        opts.endpoint = needValue('--path', next());
        break;
      case '--token':
        opts.token = needValue('--token', next());
        break;
      case '--stateless':
        opts.stateless = true;
        break;
      case '--json-response':
        opts.enableJsonResponse = true;
        break;
      case '-h':
      case '--help':
        opts.help = true;
        break;
      default:
        throw new Error(`未知参数: ${arg}（用 --help 查看用法）`);
    }
  }
  return opts;
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`[win11-sandbox-agent] ${err.message}\n`);
    process.exit(2);
  }

  if (opts.help) {
    process.stdout.write(HELP);
    return;
  }

  if (!opts.http) {
    await startServer();
    return;
  }

  // 延迟加载：stdio 场景不必加载 HTTP 相关代码
  const { startHttpServer } = await import('../src/http.js');
  const instance = await startHttpServer(opts);

  const shutdown = (signal) => {
    process.stderr.write(`[win11-sandbox-agent] 收到 ${signal}，正在关闭...\n`);
    instance
      .close()
      .then(() => process.exit(0))
      .catch(() => process.exit(1));
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  process.stderr.write(`[win11-sandbox-agent] 启动失败: ${err?.stack ?? err}\n`);
  process.exit(1);
});