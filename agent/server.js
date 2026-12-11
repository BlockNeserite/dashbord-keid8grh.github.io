import http from 'node:http';
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { TradingAgent } from '../js/engine/tradingAgent.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DEFAULT_ROOT_DIR = path.resolve(__dirname, '..');
const DEFAULT_STATE_FILE = path.join(DEFAULT_ROOT_DIR, 'data', 'state.json');
const MAX_BODY_BYTES = 64 * 1024; // 64 KiB

const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
});

const CORS_HEADERS = Object.freeze({
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
});

const BLOCKED_STATIC_PATHS = new Set([
  'data',
  'agent',
  'tests',
  'docs',
  'node_modules',
  'package.json',
  'package-lock.json',
]);

class HttpError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.name = 'HttpError';
    this.statusCode = statusCode;
  }
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    ...CORS_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function sendText(res, statusCode, message, extraHeaders = {}) {
  const body = String(message);
  res.writeHead(statusCode, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

async function readJsonBody(req, { allowEmpty = false } = {}) {
  const chunks = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    totalBytes += chunk.length;
    if (totalBytes > MAX_BODY_BYTES) {
      throw new HttpError(413, 'Request body too large');
    }
    chunks.push(chunk);
  }

  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) {
    if (allowEmpty) return {};
    throw new HttpError(400, 'Request body must be a JSON object');
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HttpError(400, 'Invalid JSON payload');
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'JSON body must be an object');
  }

  return parsed;
}

function loadSavedAgent(stateFile, configOverrides, logError) {
  if (stateFile) {
    try {
      const raw = readFileSync(stateFile, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        let restored;
        if (typeof TradingAgent.fromState === 'function') {
          restored = TradingAgent.fromState(parsed);
          if (configOverrides && Object.keys(configOverrides).length > 0) {
            restored.updateConfig(configOverrides);
          }
        } else {
          restored = new TradingAgent(configOverrides, parsed);
        }
        if (typeof restored.pause === 'function') {
          restored.pause();
        }
        return restored;
      }
    } catch (err) {
      if (!err || err.code !== 'ENOENT') {
        logError(
          `[agent] Failed to load state from ${stateFile}; starting fresh:`,
          err?.message ?? err
        );
      }
    }
  }

  return new TradingAgent(configOverrides);
}

function hasUnsafePathSegments(rawPathname, decodedPathname) {
  if (decodedPathname.includes('\0') || rawPathname.includes('\0')) {
    return true;
  }

  const candidates = [rawPathname, decodedPathname];
  for (const candidate of candidates) {
    if (candidate.includes('\\')) return true;
    const segments = candidate.split('/').filter(Boolean);
    for (const seg of segments) {
      if (seg === '.' || seg === '..' || seg.startsWith('.')) {
        return true;
      }
    }
  }

  return false;
}

export function createServer(options = {}) {
  const portOption = options.port ?? Number(process.env.PORT ?? 3000);
  const hostOption = options.host ?? process.env.HOST;
  const rootDir = path.resolve(options.rootDir ?? DEFAULT_ROOT_DIR);
  const rootDirWithSep = rootDir.endsWith(path.sep) ? rootDir : `${rootDir}${path.sep}`;
  const stateFile =
    options.stateFile === null || options.stateFile === false
      ? null
      : path.resolve(options.stateFile ?? DEFAULT_STATE_FILE);
  const autoStart = options.autoStart ?? true;
  const initialTick = options.initialTick ?? autoStart;
  const quiet = options.quiet ?? false;

  const logError = (...args) => {
    if (!quiet) console.error(...args);
  };

  const startedAt = Date.now();
  const agent = loadSavedAgent(stateFile, options.config, logError);

  // Coalesced, serialized atomic persistence to avoid overlapping writes or torn JSON
  let writeChain = Promise.resolve();
  let pendingWrite = false;

  async function writeAtomicSnapshot() {
    if (!stateFile) return;

    const dir = path.dirname(stateFile);
    await fs.mkdir(dir, { recursive: true });

    const snapshot =
      typeof agent.exportState === 'function' ? agent.exportState() : agent.getState();
    const payload = JSON.stringify(snapshot, null, 2);
    const suffix = `${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`;
    const tmpFile = `${stateFile}.${suffix}.tmp`;

    try {
      await fs.writeFile(tmpFile, payload, 'utf8');
      await fs.rename(tmpFile, stateFile);
    } catch (err) {
      try {
        await fs.unlink(tmpFile);
      } catch {
        // Ignore cleanup failure
      }
      throw err;
    }
  }

  function persistState() {
    if (!stateFile) return Promise.resolve();
    if (pendingWrite) {
      return writeChain;
    }
    pendingWrite = true;
    writeChain = writeChain
      .catch(() => {})
      .then(async () => {
        pendingWrite = false;
        await writeAtomicSnapshot();
      });
    return writeChain;
  }

  // Serialize ticks and persist state after every tick (manual, boot, or background interval)
  let tickChain = Promise.resolve();
  const rawTick = agent.tick.bind(agent);
  agent.tick = (...args) => {
    const run = tickChain.then(async () => {
      const state = await rawTick(...args);
      await persistState().catch((err) => {
        logError('[agent] Failed to persist state after tick:', err?.message ?? err);
      });
      return state;
    });
    tickChain = run.catch(() => {});
    return run;
  };

  async function handleApiRequest(req, res, pathname) {
    const method = (req.method || 'GET').toUpperCase();

    if (method === 'OPTIONS') {
      res.writeHead(204, CORS_HEADERS);
      res.end();
      return;
    }

    const routes = {
      '/api/health': {
        GET: async () => {
          const uptimeSec = Math.floor((Date.now() - startedAt) / 1000);
          sendJson(res, 200, { ok: true, mode: 'server', uptimeSec });
        },
      },
      '/api/state': {
        GET: async () => {
          sendJson(res, 200, agent.getState());
        },
      },
      '/api/trades': {
        GET: async () => {
          sendJson(res, 200, { trades: agent.getState().trades });
        },
      },
      '/api/equity': {
        GET: async () => {
          sendJson(res, 200, { equityHistory: agent.getState().equityHistory });
        },
      },
      '/api/agent/start': {
        POST: async () => {
          agent.start();
          await persistState().catch((err) => {
            logError('[agent] Failed to persist state after start:', err?.message ?? err);
          });
          sendJson(res, 200, agent.getState());
        },
      },
      '/api/agent/pause': {
        POST: async () => {
          agent.pause();
          await persistState().catch((err) => {
            logError('[agent] Failed to persist state after pause:', err?.message ?? err);
          });
          sendJson(res, 200, agent.getState());
        },
      },
      '/api/agent/tick': {
        POST: async () => {
          const state = await agent.tick();
          sendJson(res, 200, state);
        },
      },
      '/api/config': {
        POST: async () => {
          const body = await readJsonBody(req, { allowEmpty: false });
          const state = agent.updateConfig(body);
          await persistState();
          sendJson(res, 200, state);
        },
      },
      '/api/reset': {
        POST: async () => {
          const body = await readJsonBody(req, { allowEmpty: true });
          if (body.initialBalance !== undefined) {
            const balance = Number(body.initialBalance);
            if (!Number.isFinite(balance) || balance <= 0) {
              throw new HttpError(400, 'initialBalance must be a positive finite number');
            }
            const state = agent.reset(balance);
            await persistState();
            sendJson(res, 200, state);
            return;
          }
          const state = agent.reset();
          await persistState();
          sendJson(res, 200, state);
        },
      },
    };

    const routeHandlers = routes[pathname];
    if (!routeHandlers) {
      sendJson(res, 404, { error: 'Not Found' });
      return;
    }

    const handler = routeHandlers[method];
    if (!handler) {
      const allowed = Object.keys(routeHandlers).concat('OPTIONS').join(', ');
      sendJson(res, 405, { error: 'Method Not Allowed' }, { Allow: allowed });
      return;
    }

    await handler();
  }

  async function handleStaticRequest(req, res, rawPathOnly, normalizedUrlPath) {
    const method = (req.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      sendText(res, 405, 'Method Not Allowed', { Allow: 'GET, HEAD' });
      return;
    }

    let decodedPathname;
    try {
      decodedPathname = decodeURIComponent(normalizedUrlPath);
    } catch {
      sendText(res, 400, 'Bad Request');
      return;
    }

    if (
      hasUnsafePathSegments(rawPathOnly, normalizedUrlPath) ||
      hasUnsafePathSegments(normalizedUrlPath, decodedPathname)
    ) {
      sendText(res, 403, 'Forbidden');
      return;
    }

    const normalizedPath = decodedPathname === '/' ? '/index.html' : decodedPathname;
    const relativePath = normalizedPath.replace(/^\/+/, '');
    const firstSegment = relativePath.split('/')[0];
    if (BLOCKED_STATIC_PATHS.has(firstSegment)) {
      sendText(res, 403, 'Forbidden');
      return;
    }

    const resolvedPath = path.resolve(rootDir, relativePath);
    if (!resolvedPath.startsWith(rootDirWithSep)) {
      sendText(res, 403, 'Forbidden');
      return;
    }

    let stats;
    try {
      stats = await fs.stat(resolvedPath);
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
        sendText(res, 404, 'Not Found');
        return;
      }
      throw err;
    }

    if (!stats.isFile()) {
      sendText(res, 404, 'Not Found');
      return;
    }

    const ext = path.extname(resolvedPath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const content = await fs.readFile(resolvedPath);

    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': content.length,
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    });

    if (method === 'HEAD') {
      res.end();
    } else {
      res.end(content);
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      const rawUrl = req.url || '/';
      const rawPathOnly = rawUrl.split(/[?#]/, 1)[0] || '/';
      const parsedUrl = new URL(rawUrl, 'http://localhost');
      const pathname = parsedUrl.pathname;

      if (pathname === '/api' || pathname.startsWith('/api/')) {
        await handleApiRequest(req, res, pathname);
      } else {
        await handleStaticRequest(req, res, rawPathOnly, pathname);
      }
    } catch (err) {
      if (res.headersSent) {
        res.end();
        return;
      }
      if (err instanceof HttpError) {
        sendJson(res, err.statusCode, { error: err.message });
        return;
      }
      logError('[server] Unhandled request error:', err);
      const isApi = (req.url || '').startsWith('/api');
      if (isApi) {
        sendJson(res, 500, { error: 'Internal Server Error' });
      } else {
        sendText(res, 500, 'Internal Server Error');
      }
    }
  });

  async function start() {
    if (server.listening) {
      const address = server.address();
      const activePort = typeof address === 'object' && address ? address.port : portOption;
      return {
        port: activePort,
        host: hostOption || '127.0.0.1',
        url: `http://127.0.0.1:${activePort}`,
      };
    }

    if (initialTick) {
      try {
        await agent.tick();
      } catch (err) {
        logError('[agent] Initial boot tick failed:', err?.message ?? err);
      }
    }

    if (autoStart) {
      agent.start();
    }

    await new Promise((resolve, reject) => {
      const onError = (err) => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      if (hostOption) {
        server.listen(portOption, hostOption);
      } else {
        server.listen(portOption);
      }
    });

    const address = server.address();
    const activePort = typeof address === 'object' && address ? address.port : portOption;
    const displayHost = hostOption && hostOption !== '0.0.0.0' && hostOption !== '::' ? hostOption : '127.0.0.1';

    return {
      port: activePort,
      host: displayHost,
      url: `http://${displayHost}:${activePort}`,
    };
  }

  async function close() {
    agent.pause();
    await tickChain.catch(() => {});
    await writeChain.catch(() => {});

    if (server.listening) {
      if (typeof server.closeIdleConnections === 'function') {
        server.closeIdleConnections();
      }
      await new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  }

  return {
    server,
    agent,
    start,
    close,
  };
}

const isMainModule =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMainModule) {
  const port = Number(process.env.PORT ?? 3000);
  const instance = createServer({ port });

  let shuttingDown = false;
  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n[server] Received ${signal}, shutting down gracefully...`);
    try {
      await instance.close();
      console.log('[server] State persisted and HTTP server closed.');
      process.exit(0);
    } catch (err) {
      console.error('[server] Error during shutdown:', err);
      process.exit(1);
    }
  }

  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));

  instance
    .start()
    .then(({ url }) => {
      const state = instance.agent.getState();
      console.log(`[server] Crypto No-Loss Trading Agent listening on ${url}`);
      console.log(
        `[agent] running=${state.running} feedSource=${state.feedSource} tickCount=${state.tickCount}`
      );
    })
    .catch((err) => {
      console.error('[server] Failed to start:', err);
      process.exit(1);
    });
}
