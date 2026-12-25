import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDemoEngine } from './src/engine.mjs';
import { createFreqtradeReader } from './src/freqtrade.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const publicDirectory = path.join(root, 'public');
const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || '0.0.0.0';
const demo = createDemoEngine();
const freqtrade = createFreqtradeReader({
  baseUrl: process.env.FREQTRADE_API_URL,
  username: process.env.FREQTRADE_USERNAME,
  password: process.env.FREQTRADE_PASSWORD,
  signalFile: process.env.NABD_SIGNAL_FILE
    ? path.resolve(process.env.NABD_SIGNAL_FILE)
    : path.resolve(root, '..', 'user_data', 'tradingagents_signals.json'),
});

const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function sendJson(response, status, payload) {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(body);
}

async function serveStatic(request, response, pathname) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    sendJson(response, 405, { error: 'Method not allowed' });
    return;
  }
  let relativePath;
  try {
    relativePath = decodeURIComponent(pathname === '/' ? '/index.html' : pathname);
  } catch {
    sendJson(response, 400, { error: 'Invalid path' });
    return;
  }
  const filePath = path.resolve(publicDirectory, `.${relativePath}`);
  if (!filePath.startsWith(`${publicDirectory}${path.sep}`)) {
    sendJson(response, 403, { error: 'Forbidden' });
    return;
  }
  try {
    const content = await readFile(filePath);
    response.writeHead(200, {
      'Content-Type': mimeTypes[path.extname(filePath)] || 'application/octet-stream',
      'Content-Length': content.length,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'",
    });
    response.end(request.method === 'HEAD' ? undefined : content);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'EISDIR') {
      sendJson(response, 404, { error: 'Not found' });
    } else {
      console.error('Static file error:', error.message);
      sendJson(response, 500, { error: 'Unable to load file' });
    }
  }
}

async function readBody(request) {
  let body = '';
  for await (const chunk of request) {
    body += chunk;
    if (body.length > 16_384) throw new Error('Request body too large');
  }
  return body ? JSON.parse(body) : {};
}

async function handleApi(request, response, url) {
  if (url.pathname === '/api/health' && request.method === 'GET') {
    sendJson(response, 200, {
      ok: true,
      mode: freqtrade ? 'freqtrade' : 'demo',
      dryRun: freqtrade ? null : true,
      controls: freqtrade ? 'read-only' : 'demo',
    });
    return true;
  }

  if (url.pathname === '/api/dashboard' && request.method === 'GET') {
    if (freqtrade) {
      try {
        sendJson(response, 200, await freqtrade.dashboard());
      } catch (error) {
        console.error('Freqtrade connection error:', error.message);
        // Never replace a failed real-data connection with synthetic profits.
        sendJson(response, 200, {
          mode: 'unavailable',
          connection: 'unavailable',
          dryRun: null,
          exchange: 'Binance',
          running: false,
          updatedAt: new Date().toISOString(),
          wallet: { starting: 0, equity: 0, realizedPnl: 0, unrealizedPnl: 0 },
          stats: { openTrades: 0, totalTrades: 0, winRate: 0, maxOpenTrades: 0 },
          pairs: [],
          trades: [],
          signals: [],
          strategy: { name: 'Freqtrade', description: 'لا توجد بيانات متاحة', rules: [], modelLabel: '' },
          risk: {},
          connectionError: 'تعذر الاتصال بـ Freqtrade؛ لم تُعرض بيانات محاكاة أو أرباح افتراضية.',
        });
      }
    } else {
      sendJson(response, 200, demo.getDashboard());
    }
    return true;
  }

  if (url.pathname === '/api/control' && request.method === 'POST') {
    if (freqtrade) {
      sendJson(response, 409, {
        error: 'التحكم في Freqtrade مقيد في هذا النموذج. استخدم واجهة Freqtrade الآمنة.',
      });
      return true;
    }
    try {
      const body = await readBody(request);
      sendJson(response, 200, demo.control(body.action));
    } catch {
      sendJson(response, 400, { error: 'طلب غير صالح' });
    }
    return true;
  }

  if (url.pathname.startsWith('/api/')) {
    sendJson(response, 404, { error: 'Endpoint not found' });
    return true;
  }
  return false;
}

const server = http.createServer(async (request, response) => {
  const url = new URL(request.url || '/', `http://${request.headers.host || 'localhost'}`);
  try {
    if (await handleApi(request, response, url)) return;
    await serveStatic(request, response, url.pathname);
  } catch (error) {
    console.error('Request error:', error.message);
    if (!response.headersSent) sendJson(response, 500, { error: 'Internal server error' });
    else response.end();
  }
});

server.listen(port, host, () => {
  console.log(`Nabd Hybrid Trader listening on http://${host}:${port}`);
  console.log(`Mode: ${freqtrade ? 'Freqtrade read-only proxy' : 'local Dry Run demo'}`);
});
