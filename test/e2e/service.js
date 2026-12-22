import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';

// Every test file runs its own container, so the files can run at the same time.
export const IMAGE = 'trakt-letterboxd-sync-e2e';
export const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
export const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

export const films = {
  1: { slug: 'heat', title: 'Heat', year: 1995 },
  2: { slug: 'parasite-2019', title: 'Parasite', year: 2019 },
  3: { slug: 'ronin', title: 'Ronin', year: 1998 },
  4: { slug: 'paris-texas', title: 'Paris, "Texas"', year: 1984 },
};
for (let i = 100; i < 160; i++) films[i] = { slug: `film-${i}`, title: `Film ${i}`, year: 2000 };

let id = 1;
export const watch = (tmdb, at, title = films[tmdb]?.title ?? 'Unknown to Letterboxd') => ({
  id: id++, watched_at: at, movie: { title, year: films[tmdb]?.year ?? 2001, ids: { trakt: tmdb ?? 9999, tmdb, imdb: null } },
});
export const logged = (tmdb, date, n) => ({ id: String(n), ...films[tmdb], date });
export const statuses = (s) => Object.fromEntries(
  Object.entries(Object.groupBy(s.preview.items, (i) => i.status)).map(([k, v]) => [k, v.length]),
);

export async function startService(t, name, options = []) {
  const container = `tls-e2e-${name}`;
  const run = () => docker(
    'run', '-d', '--name', container, '-p', '127.0.0.1::8080', '-p', '127.0.0.1::443', '--add-host', 'letterboxd.com:127.0.0.1',
    '-v', `${process.env.MOCKS}:/mocks:ro`, '-e', 'NODE_OPTIONS=--import /mocks/mocks.mjs',
    '-e', 'CHROMIUM_FLAGS=--ignore-certificate-errors', '-e', 'TRAKT_CLIENT_ID=good', '-e', 'TRAKT_CLIENT_SECRET=hidden-secret', ...options, IMAGE,
  );
  run();
  t.after(() => docker('rm', '-fv', container));

  const service = { container, docker };
  const readPorts = () => {
    service.app = `http://localhost:${docker('port', container, '8080').split(':').pop()}`;
    service.site = `https://localhost:${docker('port', container, '443').split(':').pop()}/mock`;
  };
  const act = async (action, body = {}, headers = {}) => {
    const r = await fetch(`${service.app}/api/${action}`, {
      method: 'POST', headers: { Origin: service.app, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
    });
    return { status: r.status, ...(await r.json()) };
  };
  const state = async () => (await fetch(`${service.app}/api/state`)).json();
  const mock = async (changes) => (await fetch(service.site, { method: 'POST', body: changes ? JSON.stringify(changes) : '' })).json();
  const until = async (check, what, seconds = 60) => {
    for (let i = 0; i < seconds * 5; i++) {
      const s = await state().catch(() => null);
      if (s && check(s)) return s;
      await sleep(200);
    }
    throw new Error(`Timed out: ${what}. Job: ${JSON.stringify((await state()).job)}`);
  };
  const job = async (action, body) => {
    assert.deepEqual(await act(action, body), { status: 200 });
    return until((s) => s.job && s.job.state !== 'running', action);
  };
  const ready = async () => {
    readPorts();
    for (let i = 0; i < 60 && !await mock().catch(() => null); i++) await sleep(300);
  };
  const connect = async () => {
    await act('connectTrakt');
    await until((s) => s.trakt?.username && !s.device, 'Trakt login');
    await mock({ loggedIn: true });
    return job('connectLetterboxd');
  };
  const restart = async () => {
    docker('restart', container);
    await ready();
  };
  const kill = async () => {
    docker('kill', container);
    docker('start', container);
    await ready();
  };
  await ready();
  return Object.assign(service, { act, state, mock, until, job, connect, restart, kill });
}
