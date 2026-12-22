// All state lives in one JSON file, written atomically and readable only by the service user.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const FILE = join(process.env.DATA_DIR ?? './data', 'state.json');

const DEFAULTS = {
  trakt: null, // { tokens, username }
  device: null, // pending Trakt login { userCode, url } or { error }
  letterboxd: null, // { username }
  lastLetterboxdUser: null,
  settings: { autoSync: true, intervalMinutes: 60, windowDays: 1, timeZone: null, syncRatings: true, replaceRatings: false, cleanWatchlist: true },
  syncSince: null, // automatic sync only covers watches from this moment on
  lastMoviesActivity: null,
  ledger: {}, // Trakt history id -> { status, reason?, attempts?, rating?, title, year, date, at }
  ratedFilms: {}, // Trakt film id -> { rating, done, attempts }: the last rating dealt with
  sentRatings: {}, // Letterboxd slug -> rating this service wrote
  unlist: {}, // Letterboxd slug -> failed attempts: watched films still to take off the watchlist
  slugs: {}, // "tmdb:123" -> Letterboxd slug
  job: null, // { kind, state, message, done, total, needsBrowser }
  preview: null, // { from, to, at, items }
  lastSync: null, // { at, added, existing, failed, rated, unlisted }
  attention: null, // { code, message }
  lastChecked: null,
};

function load() {
  try {
    return JSON.parse(readFileSync(FILE, 'utf8'));
  } catch (error) {
    // A damaged file must stop startup. Starting empty would forget what was synced.
    if (error.code !== 'ENOENT') throw error;
    return {};
  }
}

const state = { ...structuredClone(DEFAULTS), ...load() };
state.settings = { ...DEFAULTS.settings, ...state.settings };

export let version = 1;

export const get = (key) => structuredClone(state[key]);

export function set(values) {
  Object.assign(state, structuredClone(values));
  version++;
  mkdirSync(dirname(FILE), { recursive: true });
  writeFileSync(`${FILE}.tmp`, JSON.stringify(state), { mode: 0o600 });
  renameSync(`${FILE}.tmp`, FILE);
}

/** What the web page may see: everything except credentials. */
export function publicState() {
  const { trakt, slugs, ledger, ratedFilms, sentRatings, unlist, ...rest } = state;
  return {
    ...rest,
    version,
    trakt: trakt && { username: trakt.username, connected: Boolean(trakt.tokens) },
  };
}

/** Everything the service did, newest first. Repeat scrobbles of one film on one day are one line. */
export function activity() {
  const lines = new Map(Object.values(state.ledger).map((item) => [`${item.title} ${item.year} ${item.date}`, item]));
  return [...lines.values()].sort((a, b) => b.at - a.at || b.date.localeCompare(a.date));
}
