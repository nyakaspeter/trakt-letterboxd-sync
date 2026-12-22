// Runs the display and Chromium, and talks to the bridge extension inside it.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { WebSocketServer } from 'ws';
import { SyncError } from './errors.js';

const PROFILE = resolve(process.env.DATA_DIR ?? './data', 'browser');
const BRIDGE_PORT = 8081;
const children = new Set();
let stopping = false;
let socket = null;
let nextId = 1;
const pending = new Map();

/** Keep a program running. `leftovers` are files that a killed run leaves behind and that would stop the next one. */
function supervise(command, args, leftovers, env = process.env) {
  for (const file of leftovers) rmSync(file, { force: true });
  const child = spawn(command, args, { stdio: 'ignore', env });
  children.add(child);
  child.on('error', (error) => console.error(`${command}: ${error.message}`));
  child.on('close', (code) => {
    children.delete(child);
    if (stopping) return;
    console.error(`${command} exited (${code}), restarting`);
    setTimeout(() => supervise(command, args, leftovers, env), 2000);
  });
}

/**
 * Chromium caches extension code in the saved profile, keyed by the extension's folder. A folder
 * named after the content makes an updated bridge a new extension instead of a stale cached one.
 */
function prepareBridge() {
  const source = resolve(import.meta.dirname, '../bridge');
  const hash = createHash('sha256');
  for (const name of readdirSync(source).sort()) hash.update(name).update(readFileSync(join(source, name)));
  const target = join(tmpdir(), `bridge-${hash.digest('hex').slice(0, 16)}`);
  cpSync(source, target, { recursive: true });
  return target;
}

function startChromium() {
  mkdirSync(PROFILE, { recursive: true });
  supervise('chromium', [
    `--user-data-dir=${PROFILE}`,
    `--load-extension=${prepareBridge()}`,
    '--no-sandbox', // Docker's default seccomp profile blocks Chromium's own sandbox
    '--disable-dev-shm-usage', '--password-store=basic',
    '--no-first-run', '--no-default-browser-check', '--hide-crash-restore-bubble',
    '--window-position=0,0', '--window-size=1280,860',
    ...(process.env.CHROMIUM_FLAGS?.split(' ') ?? []),
    'about:blank',
  ], ['SingletonLock', 'SingletonCookie', 'SingletonSocket'].map((name) => join(PROFILE, name)), { ...process.env, DISPLAY: ':1' });
}

export function startBrowser() {
  const server = new WebSocketServer({ host: '127.0.0.1', port: BRIDGE_PORT });
  server.on('connection', (connection, request) => {
    if (!request.headers.origin?.startsWith('chrome-extension://')) return connection.close();
    socket = connection;
    const ping = setInterval(() => connection.send('{"command":"ping"}'), 20000);
    connection.on('message', (data) => {
      const { id, result, error } = JSON.parse(data);
      const call = pending.get(id);
      pending.delete(id);
      if (error) call?.reject(new Error(error));
      else call?.resolve(result);
    });
    connection.on('close', () => {
      clearInterval(ping);
      if (socket === connection) socket = null;
      for (const call of pending.values()) call.reject(new Error('Browser restarted'));
      pending.clear();
    });
    return undefined;
  });
  supervise('Xvnc', [':1', '-geometry', '1280x860', '-depth', '24', '-SecurityTypes', 'None', '-localhost', '-rfbport', '5901'],
    ['/tmp/.X1-lock', '/tmp/.X11-unix/X1']);
  setTimeout(startChromium, 1500);
}

export function stopBrowser() {
  stopping = true;
  const exits = [...children].map((child) => new Promise((done) => { child.on('close', done); child.kill('SIGTERM'); }));
  return Promise.race([Promise.all(exits), new Promise((r) => { setTimeout(r, 7000); })]);
}

export async function call(command, ...args) {
  for (let waited = 0; !socket; waited += 500) {
    if (waited > 30000) throw new SyncError('browser', 'The built-in browser is not responding. Restart the container.');
    await new Promise((r) => { setTimeout(r, 500); });
  }
  const id = nextId++;
  return new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('Browser timed out')); }, 30000);
    pending.set(id, {
      resolve: (v) => { clearTimeout(timer); resolvePromise(v); },
      reject: (e) => { clearTimeout(timer); reject(e); },
    });
    socket.send(JSON.stringify({ id, command, args }));
  });
}
