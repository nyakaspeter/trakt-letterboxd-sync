// Trakt API client: device login, single-use refresh tokens, history.
import { get, set } from './store.js';
import { SyncError } from './errors.js';

// Public identifier of this project's Trakt app. TRAKT_CLIENT_ID replaces it with your own.
const CLIENT_ID = process.env.TRAKT_CLIENT_ID || 'S4MUaroJpGaN6W8Sampj3Gsr4wB_gJgsOsb_yprCKd4';
const CLIENT_SECRET = process.env.TRAKT_CLIENT_SECRET || '';
const client = { client_id: CLIENT_ID, ...(CLIENT_SECRET && { client_secret: CLIENT_SECRET }) };

const AUTH = 'https://auth.trakt.tv';
const API = 'https://api.trakt.tv';
const REDIRECT = 'urn:ietf:wg:oauth:2.0:oob';
const USER_AGENT = 'trakt-letterboxd-sync/1.0.0';
const PAGE_SIZE = 250; // Trakt's documented maximum

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

const post = (path, body) => fetch(`${AUTH}${path}`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'User-Agent': USER_AGENT },
  signal: AbortSignal.timeout(30000),
  body: JSON.stringify(body),
});

export async function startDeviceLogin() {
  const res = await post('/oauth/device/code', { client_id: CLIENT_ID });
  if (!res.ok) {
    throw new SyncError('trakt-app', `Trakt rejected this service's app (HTTP ${res.status}). If you set TRAKT_CLIENT_ID, check it.`);
  }
  return res.json();
}

/** Polls until the user approves the code. Resolves to tokens. */
export async function pollDeviceLogin({ code, isCancelled = () => false }) {
  const deadline = Date.now() + code.expires_in * 1000;
  let interval = code.interval * 1000;
  while (Date.now() < deadline) {
    await sleep(interval);
    if (isCancelled()) throw new SyncError('cancelled', 'Trakt login cancelled.');
    const res = await post('/oauth/device/token', {
      code: code.device_code,
      ...client,
    });
    if (res.ok) return res.json();
    if (res.status === 429) interval += 1000;
    else if (res.status === 418) throw new SyncError('trakt-auth', 'The Trakt login was denied.');
    else if (res.status === 410) break;
    else if (res.status !== 400 && res.status < 500) {
      throw new SyncError('trakt-auth', `Trakt login failed (HTTP ${res.status}). If the Trakt app has a client secret, set TRAKT_CLIENT_SECRET.`);
    }
  }
  throw new SyncError('trakt-auth', 'The Trakt code expired. Start again to get a new one.');
}

let refreshing = null;

// Refresh tokens are single-use, so concurrent callers must share one refresh.
function refresh() {
  refreshing ??= (async () => {
    const trakt = get('trakt');
    const res = await post('/oauth/token', {
      grant_type: 'refresh_token',
      refresh_token: trakt.tokens.refresh_token,
      redirect_uri: REDIRECT,
      ...client,
    });
    if (res.status === 400 || res.status === 401) {
      throw new SyncError('trakt-auth', 'Trakt signed this app out. Connect Trakt again.');
    }
    if (!res.ok) throw new SyncError('network', `Trakt is unavailable (HTTP ${res.status}).`);
    const tokens = await res.json();
    set({ trakt: { ...trakt, tokens } });
    return tokens;
  })().finally(() => { refreshing = null; });
  return refreshing;
}

export async function api(path) {
  const trakt = get('trakt');
  if (!trakt?.tokens) throw new SyncError('trakt-auth', 'Connect Trakt first.');
  let { tokens } = trakt;
  let refreshed = false;
  if ((tokens.created_at + tokens.expires_in) * 1000 < Date.now() + 300000) {
    tokens = await refresh();
    refreshed = true;
  }
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`${API}${path}`, {
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': USER_AGENT,
        'trakt-api-version': '2',
        'trakt-api-key': CLIENT_ID,
        Authorization: `Bearer ${tokens.access_token}`,
      },
      signal: AbortSignal.timeout(30000),
    });
    if (res.ok) return res.json();
    if (res.status === 401 && !refreshed) {
      tokens = await refresh();
      refreshed = true;
    } else if ((res.status === 429 || res.status >= 500) && attempt < 3) {
      await sleep(Math.min(Number(res.headers.get('Retry-After')) || 2 ** attempt * 2, 60) * 1000);
    } else if (res.status === 401 || res.status === 403) {
      throw new SyncError('trakt-auth', `Trakt refused access (HTTP ${res.status}). Connect Trakt again.`);
    } else {
      throw new SyncError('network', `Trakt request failed (HTTP ${res.status}).`);
    }
  }
}

/** Pages until nothing new arrives, since Trakt says count headers can be placeholders. */
async function allPages(path, keyOf, onProgress = () => {}) {
  const items = new Map();
  for (let page = 1; ; page++) {
    const batch = await api(`${path}?page=${page}&limit=${PAGE_SIZE}`);
    const before = items.size;
    for (const item of batch) items.set(keyOf(item), item);
    onProgress(items.size);
    if (!batch.length || items.size === before) return [...items.values()];
  }
}

/** Every film play on the account. */
export const movieHistory = (onProgress) => allPages('/sync/history/movies', (item) => item.id, onProgress);

export const movieRatings = () => allPages('/sync/ratings/movies', (item) => item.movie.ids.trakt);

export const userSettings = () => api('/users/settings');
/** Changes whenever the user watches or rates a film. */
export async function moviesActivity() {
  const { movies } = await api('/sync/last_activities');
  return `${movies.watched_at} ${movies.rated_at}`;
}
