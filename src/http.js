/**
 * Streamable HTTP 传输层（MCP 2025-03-26 / 2025-06-18 规范的 streamableHttp）
 *
 * 与 stdio 并存：stdio 是默认，HTTP 需显式开启（--http）。
 *
 * 安全默认值（本服务能执行 PowerShell，绝不可裸奔）：
 *   - 只监听 127.0.0.1（回环），不监听 0.0.0.0
 *   - 校验 Host 头，防 DNS rebinding
 *   - 可选 Bearer Token（--token 或环境变量 SANDBOX_MCP_TOKEN）
 *
 * 会话模型：
 *   - 有状态（默认）：一个 sessionId 对应一个 McpServer + transport
 *   - 无状态（--stateless）：每个请求新建，互不共享状态
 */
import http from 'node:http';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

import { createServer, SERVER_VERSION, TOOL_COUNT, SERVER_NAME } from './server.js';
import { ensureWorkspace } from './lib/paths.js';

export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_PORT = 3200;
export const DEFAULT_PATH = '/mcp';

/** 请求体上限：MCP 请求都是小 JSON，4MB 足够 */
const MAX_BODY_BYTES = 4 * 1024 * 1024;

function log(msg) {
  // 一律走 stderr，避免污染 JSON-RPC 流
  process.stderr.write(`[win11-sandbox-agent http] ${msg}\n`);
}

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', error: { code, message }, id: id ?? null };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error(`请求体超过 ${MAX_BODY_BYTES} 字节上限`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function isLoopbackHostname(hostname) {
  const h = String(hostname).toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
}

/** 从 Host 头里取出主机名（兼容 [::1]:3200 这种 IPv6 写法） */
function hostnameOf(hostHeader) {
  const raw = String(hostHeader || '');
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    return (end > 0 ? raw.slice(0, end + 1) : raw).toLowerCase();
  }
  const colon = raw.lastIndexOf(':');
  return (colon > 0 ? raw.slice(0, colon) : raw).toLowerCase();
}

/**
 * 启动 Streamable HTTP 服务端。
 * @returns {Promise<{ url: string, httpServer: import('node:http').Server, close: () => Promise<void>, sessionCount: () => number }>}
 */
export async function startHttpServer(options = {}) {
  const host = options.host ?? process.env.SANDBOX_MCP_HOST ?? DEFAULT_HOST;
  const port = Number(options.port ?? process.env.SANDBOX_MCP_PORT ?? DEFAULT_PORT);
  const endpoint = options.endpoint ?? process.env.SANDBOX_MCP_PATH ?? DEFAULT_PATH;
  const stateless = Boolean(options.stateless);
  const bearer = options.token ?? process.env.SANDBOX_MCP_TOKEN ?? '';
  const enableJsonResponse = Boolean(options.enableJsonResponse);

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`端口不合法: ${port}（应为 1-65535 的整数）`);
  }
  if (!endpoint.startsWith('/')) {
    throw new Error(`路径必须以 / 开头，收到: ${endpoint}`);
  }

  ensureWorkspace();

  /** sessionId -> transport（仅 stateful） */
  const sessions = new Map();
  let shuttingDown = false;

  const checkBearer = (req) => {
    if (!bearer) return true;
    const header = req.headers['authorization'] || '';
    const match = /^Bearer\s+(.+)$/i.exec(String(header));
    if (!match) return false;
    const given = Buffer.from(match[1], 'utf8');
    const want = Buffer.from(bearer, 'utf8');
    if (given.length !== want.length) return false;
    return timingSafeEqual(given, want);
  };

  const checkHost = (req) => {
    const hn = hostnameOf(req.headers.host);
    if (isLoopbackHostname(hn)) return true;
    // 显式绑定到非回环地址时，允许该地址本身
    if (!isLoopbackHostname(host) && hn === String(host).toLowerCase()) return true;
    return false;
  };

  const applyCors = (req, res) => {
    const origin = req.headers.origin;
    if (!origin) return;
    let allowed = false;
    try {
      allowed = isLoopbackHostname(new URL(origin).hostname);
    } catch {
      allowed = false;
    }
    if (!allowed) return;
    res.setHeader('access-control-allow-origin', origin);
    res.setHeader('vary', 'Origin');
    res.setHeader('access-control-allow-credentials', 'true');
    res.setHeader('access-control-expose-headers', 'mcp-session-id, mcp-protocol-version');
  };

  const sendJson = (res, status, payload) => {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(body),
      'cache-control': 'no-store',
    });
    res.end(body);
  };

  /** 新建一个 session（stateful）或一次性 transport（stateless）并交给它处理 */
  const dispatchToNewTransport = async (req, res, parsedBody) => {
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: stateless ? undefined : () => randomUUID(),
      enableJsonResponse,
      onsessioninitialized: stateless
        ? undefined
        : (sid) => {
            sessions.set(sid, transport);
            log(`会话建立 ${sid}（活跃 ${sessions.size}）`);
          },
    });

    transport.onclose = () => {
      const sid = transport.sessionId;
      if (sid && sessions.get(sid) === transport) {
        sessions.delete(sid);
        log(`会话关闭 ${sid}（活跃 ${sessions.size}）`);
      }
    };
    transport.onerror = (err) => log(`传输错误: ${err?.message ?? err}`);

    // 每个会话独立 McpServer 实例，避免多客户端串状态
    const server = createServer();
    await server.connect(transport);

    if (stateless) {
      res.on('close', () => { transport.close().catch(() => {}); });
    }
    await transport.handleRequest(req, res, parsedBody);
  };

  const handlePost = async (req, res) => {
    let parsedBody;
    try {
      const raw = await readBody(req);
      if (raw.length === 0) {
        sendJson(res, 400, rpcError(null, -32700, '请求体为空'));
        return;
      }
      parsedBody = JSON.parse(raw.toString('utf8'));
    } catch (err) {
      sendJson(res, 400, rpcError(null, -32700, `JSON 解析失败: ${err?.message ?? err}`));
      return;
    }

    if (stateless) {
      await dispatchToNewTransport(req, res, parsedBody);
      return;
    }

    const sidHeader = req.headers['mcp-session-id'];
    const sid = typeof sidHeader === 'string' ? sidHeader : undefined;

    if (sid) {
      const existing = sessions.get(sid);
      if (!existing) {
        sendJson(res, 404, rpcError(null, -32001, `会话不存在或已过期: ${sid}`));
        return;
      }
      await existing.handleRequest(req, res, parsedBody);
      return;
    }

    // 无 session：只有 initialize 能开新会话
    const messages = Array.isArray(parsedBody) ? parsedBody : [parsedBody];
    const isInit = messages.some((m) => m && typeof m === 'object' && m.method === 'initialize');
    if (!isInit) {
      sendJson(
        res,
        400,
        rpcError(null, -32000, '缺少 Mcp-Session-Id 头；只有 initialize 请求可以创建新会话'),
      );
      return;
    }
    await dispatchToNewTransport(req, res, parsedBody);
  };

  /** GET（SSE 流）与 DELETE（终止会话）都必须带合法 session */
  const handleStreamOrDelete = async (req, res) => {
    const sidHeader = req.headers['mcp-session-id'];
    const sid = typeof sidHeader === 'string' ? sidHeader : undefined;
    const transport = sid ? sessions.get(sid) : undefined;
    if (!transport) {
      sendJson(res, 400, rpcError(null, -32000, '缺少或无效的 Mcp-Session-Id 头'));
      return;
    }
    await transport.handleRequest(req, res);
  };

  const httpServer = http.createServer((req, res) => {
    (async () => {
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      const pathname = url.pathname.replace(/\/+$/, '') || '/';

      applyCors(req, res);

      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
          'access-control-allow-headers':
            'content-type, authorization, mcp-session-id, mcp-protocol-version, last-event-id',
          'access-control-max-age': '86400',
        });
        res.end();
        return;
      }

      if (pathname === '/health') {
        sendJson(res, 200, {
          status: 'ok',
          name: SERVER_NAME,
          version: SERVER_VERSION,
          tools: TOOL_COUNT,
          transport: 'streamable-http',
          stateless,
          activeSessions: sessions.size,
          endpoint,
        });
        return;
      }

      if (pathname !== endpoint) {
        sendJson(res, 404, rpcError(null, -32601, `未知路径: ${pathname}（MCP 端点为 ${endpoint}）`));
        return;
      }

      if (!checkHost(req)) {
        log(`拒绝 Host: ${req.headers.host}`);
        sendJson(res, 421, rpcError(null, -32600, 'Host 头不被允许（已启用 DNS rebinding 保护）'));
        return;
      }

      if (!checkBearer(req)) {
        res.setHeader('www-authenticate', 'Bearer realm="win11-sandbox-agent"');
        sendJson(res, 401, rpcError(null, -32001, '未授权：缺少或错误的 Bearer Token'));
        return;
      }

      if (req.method === 'POST') {
        await handlePost(req, res);
        return;
      }
      if (req.method === 'GET' || req.method === 'DELETE') {
        if (stateless) {
          sendJson(res, 405, rpcError(null, -32000, '无状态模式不支持 GET/DELETE'));
          return;
        }
        await handleStreamOrDelete(req, res);
        return;
      }

      res.writeHead(405, { allow: 'GET, POST, DELETE, OPTIONS' });
      res.end();
    })().catch((err) => {
      log(`未捕获异常: ${err?.stack ?? err}`);
      if (!res.headersSent) {
        try {
          sendJson(res, 500, rpcError(null, -32603, `服务端内部错误: ${err?.message ?? err}`));
        } catch {
          /* 响应已不可写 */
        }
      } else {
        try {
          res.end();
        } catch {
          /* ignore */
        }
      }
    });
  });

  await new Promise((resolve, reject) => {
    const onError = (err) => {
      httpServer.removeListener('listening', onListening);
      if (err && err.code === 'EADDRINUSE') {
        reject(new Error(`端口 ${port} 已被占用（可用 --port 换一个）`));
      } else if (err && err.code === 'EACCES') {
        reject(new Error(`没有权限监听端口 ${port}`));
      } else {
        reject(err);
      }
    };
    const onListening = () => {
      httpServer.removeListener('error', onError);
      resolve();
    };
    httpServer.once('error', onError);
    httpServer.once('listening', onListening);
    httpServer.listen(port, host);
  });

  const displayHost = host === '0.0.0.0' ? '127.0.0.1' : host;
  const url = `http://${displayHost}:${port}${endpoint}`;

  log(`Streamable HTTP 已启动 v${SERVER_VERSION}（Node ${process.version}, ${TOOL_COUNT} 个工具）`);
  log(`端点: ${url}  模式: ${stateless ? '无状态' : '有状态'}  鉴权: ${bearer ? 'Bearer Token' : '无'}`);
  if (!isLoopbackHostname(host)) {
    log(`⚠️  警告：正在监听非回环地址 ${host}，同网段任何人都能执行 PowerShell。务必设置 --token。`);
  }

  const close = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    for (const [sid, transport] of sessions) {
      try {
        await transport.close();
      } catch {
        /* ignore */
      }
      sessions.delete(sid);
    }
    await new Promise((resolve) => httpServer.close(() => resolve()));
  };

  return { url, httpServer, close, sessionCount: () => sessions.size };
}