// Web server: static page, JSON API, optional password, and a WebSocket relay to the browser view.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { extname, join, normalize, resolve } from 'node:path';
import { WebSocketServer } from 'ws';
import { actions, start } from './app.js';
import { startBrowser, stopBrowser } from './browser.js';
import { SyncError } from './errors.js';
import { activity, publicState, version } from './store.js';

const PORT = Number(process.env.PORT ?? 8080);
const PASSWORD = process.env.APP_PASSWORD ?? '';
const WEB = resolve(import.meta.dirname, '../web');
const NOVNC = resolve(import.meta.dirname, '../node_modules/@novnc/novnc');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
const SESSION = createHmac('sha256', PASSWORD).update('trakt-letterboxd-sync session').digest('hex');

const same = (a, b) => {
  const digest = (s) => createHmac('sha256', 'compare').update(s).digest();
  return timingSafeEqual(digest(a), digest(b));
};

const hostname = (request) => {
  try {
    return new URL(`http://${request.headers.host}`).hostname;
  } catch {
    return '';
  }
};

/** Without a password only this machine may use the service. The host check also stops DNS rebinding. */
function isAllowed(request) {
  if (!PASSWORD) return ['localhost', '127.0.0.1', '[::1]'].includes(hostname(request));
  const cookie = request.headers.cookie?.match(/(?:^|;\s*)session=([0-9a-f]+)/)?.[1] ?? '';
  return same(cookie, SESSION);
}

function isSameOrigin(request) {
  try {
    return new URL(request.headers.origin).host === request.headers.host;
  } catch {
    return false;
  }
}

function send(response, status, body, type = 'application/json') {
  response.writeHead(status, {
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'",
  });
  response.end(type === 'application/json' ? JSON.stringify(body) : body);
}

async function readJson(request) {
  let text = '';
  for await (const part of request) {
    text += part;
    if (text.length > 2e6) throw new SyncError('input', 'Request too large.');
  }
  return text ? JSON.parse(text) : {};
}

async function sendFile(response, root, path) {
  const file = normalize(join(root, path));
  if (!file.startsWith(root)) return send(response, 404, 'Not found', 'text/plain');
  try {
    return send(response, 200, await readFile(file), TYPES[extname(file)] ?? 'application/octet-stream');
  } catch {
    return send(response, 404, 'Not found', 'text/plain');
  }
}

async function login(request, response) {
  const { password } = await readJson(request);
  if (!PASSWORD || !same(String(password ?? ''), PASSWORD)) {
    await new Promise((r) => { setTimeout(r, 1000); });
    return send(response, 401, { error: 'Wrong password.' });
  }
  response.setHeader('Set-Cookie', `session=${SESSION}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000`);
  return send(response, 200, {});
}

async function handle(request, response) {
  const { pathname, searchParams } = new URL(request.url, 'http://service');
  if (pathname === '/healthz') return send(response, 200, { ok: true });
  if (request.method === 'POST' && !isSameOrigin(request)) return send(response, 403, { error: 'Cross-site request refused.' });
  if (request.method === 'POST' && pathname === '/login') return login(request, response);

  if (!isAllowed(request)) {
    if (!PASSWORD) return send(response, 403, 'Set APP_PASSWORD to open this service from another machine.', 'text/plain');
    if (pathname === '/style.css' || pathname === '/login.js') return sendFile(response, WEB, pathname);
    if (pathname.startsWith('/api/')) return send(response, 401, { error: 'Sign in again.' });
    return sendFile(response, WEB, '/login.html');
  }

  if (pathname === '/api/state') {
    if (Number(searchParams.get('v')) === version) return send(response, 200, { version });
    return send(response, 200, publicState());
  }
  if (request.method === 'GET' && pathname === '/api/activity') return send(response, 200, activity());
  if (request.method === 'POST' && pathname.startsWith('/api/')) {
    const name = pathname.slice(5);
    if (!Object.hasOwn(actions, name)) return send(response, 404, { error: 'Unknown action.' });
    try {
      await actions[name](await readJson(request));
      return send(response, 200, {});
    } catch (error) {
      if (!(error instanceof SyncError)) console.error(error);
      return send(response, 400, { error: error instanceof SyncError ? error.message : 'Something went wrong. See the service log.' });
    }
  }
  if (pathname.startsWith('/novnc/')) return sendFile(response, NOVNC, pathname.slice(6));
  return sendFile(response, WEB, pathname === '/' ? '/index.html' : pathname);
}

const server = createServer((request, response) => {
  handle(request, response).catch((error) => {
    console.error(error);
    if (!response.headersSent) send(response, 500, { error: 'Something went wrong. See the service log.' });
  });
});

// The browser view: WebSocket frames <-> the VNC display, which only listens inside the container.
const viewers = new WebSocketServer({ noServer: true });
server.on('upgrade', (request, socket, head) => {
  if (new URL(request.url, 'http://service').pathname !== '/view' || !isAllowed(request) || !isSameOrigin(request)) {
    socket.destroy();
    return;
  }
  viewers.handleUpgrade(request, socket, head, (viewer) => {
    const display = connect(5901, '127.0.0.1');
    display.on('data', (data) => viewer.send(data));
    display.on('close', () => viewer.close());
    display.on('error', () => viewer.close());
    viewer.on('message', (data) => display.write(data));
    viewer.on('close', () => display.destroy());
    viewer.on('error', () => display.destroy());
  });
});

server.listen(PORT, () => console.log(`Open http://localhost:${PORT}`));
startBrowser();
start();

// Chromium needs a clean exit to save the Letterboxd session.
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, async () => {
    await stopBrowser();
    process.exit(0);
  });
}
