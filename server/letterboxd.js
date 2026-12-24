// Reads and writes Letterboxd through the container's browser, signed in by the user.
// Every read is an ordinary, paced page load. If Letterboxd asks for a human check, the user
// completes it in the browser view. Nothing here tries to get around it.
import { call } from './browser.js';
import { SyncError } from './errors.js';

const BASE = 'https://letterboxd.com';
const PACE_MS = 1500;
const LOAD_TIMEOUT = 45000;
const HUMAN_TIMEOUT = 300000;
const MATCH_TIMEOUT = 600000;

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

export class LetterboxdSession {
  /** interactive: someone is at the web page, so a human check may wait for them. */
  constructor({ interactive, isCancelled, needBrowser }) {
    Object.assign(this, { interactive, isCancelled, needBrowser });
    this.lastLoad = 0;
  }

  /** Page state, or null while the tab is between documents. */
  state() {
    return call('run', 'pageState').catch((error) => {
      if (error instanceof SyncError) throw error;
      return null;
    });
  }

  checkCancelled() {
    if (this.isCancelled()) throw new SyncError('cancelled', 'Cancelled.');
  }

  async goto(path) {
    this.checkCancelled();
    await sleep(Math.max(0, this.lastLoad + PACE_MS - Date.now()));
    const previous = (await this.state())?.origin;
    await call('navigate', new URL(path, BASE).href);
    const page = await this.settle((s) => s.origin !== previous);
    this.lastLoad = Date.now();
    return page;
  }

  /** Wait for a finished Letterboxd page that satisfies `accept`. */
  async settle(accept) {
    let deadline = Date.now() + LOAD_TIMEOUT;
    let askedHuman = false;
    let challengedSince = null;
    for (;;) {
      this.checkCancelled();
      const state = await this.state();
      if (state?.ready && state.person && accept(state)) {
        if (askedHuman) this.needBrowser(false);
        return state;
      }
      challengedSince = state?.challenge ? challengedSince ?? Date.now() : null;
      if (this.interactive && !askedHuman && challengedSince && Date.now() - challengedSince > 10000) {
        askedHuman = true;
        deadline = Date.now() + HUMAN_TIMEOUT;
        this.needBrowser(true);
      }
      if (Date.now() > deadline) break;
      await sleep(400);
    }
    if (challengedSince) {
      throw new SyncError('challenge', 'Letterboxd wants to check that you are human. Press Sync now and complete the check in the browser view.');
    }
    throw new SyncError('network', 'Letterboxd did not load. It will be tried again later.');
  }

  async close() {
    await call('navigate', 'about:blank').catch(() => {});
  }

  /** Open the sign-in page and wait for the user. Returns the username. */
  async waitForLogin(timeoutMs) {
    let state = await this.goto('/sign-in/');
    const deadline = Date.now() + timeoutMs;
    while (!state?.person?.loggedIn) {
      this.checkCancelled();
      if (Date.now() > deadline) throw new SyncError('login-timeout', 'Letterboxd sign-in timed out. Try connecting again.');
      await sleep(1000);
      state = await this.state();
    }
    return state.person.username;
  }

  async gotoSignedIn(path, username) {
    const state = await this.goto(path);
    if (!state.person.loggedIn) {
      throw new SyncError('letterboxd-auth', 'Letterboxd signed this service out. Connect Letterboxd again.');
    }
    if (state.person.username.toLowerCase() !== username.toLowerCase()) {
      throw new SyncError('letterboxd-auth', `The browser is signed in to Letterboxd as ${state.person.username}, not ${username}. Connect Letterboxd again.`);
    }
    return state;
  }

  async readDiary(username, periods, onProgress) {
    const entries = new Map();
    for (const [i, period] of periods.entries()) {
      onProgress(i, periods.length);
      let path = `/${username}/diary/films/for/${period}/`;
      while (path) {
        await this.gotoSignedIn(path, username);
        const { rows, next, saysEmpty } = await call('run', 'scrapeDiary');
        // Fail closed: misreading the diary as empty would create duplicates.
        if ((!rows.length && !saysEmpty) || rows.some((r) => !r.id || !r.slug || !r.date)) {
          throw new SyncError('layout', 'Could not read your Letterboxd diary, so nothing more was added. Letterboxd may have changed its pages.');
        }
        for (const row of rows) entries.set(row.id, row);
        path = next;
      }
    }
    return [...entries.values()];
  }

  /** Every watched film with the member's own rating (1-10, or null). */
  async readFilmRatings(username, hasFilms, onProgress) {
    const all = [];
    let path = `/${username}/films/`;
    for (let page = 1; path; page++) {
      onProgress(page);
      await this.gotoSignedIn(path, username);
      const { films, next } = await call('run', 'scrapeFilmRatings');
      // Fail closed: misreading this list would overwrite ratings.
      if (films.some((f) => !f.slug) || (!films.length && (hasFilms || page > 1))) {
        throw new SyncError('layout', 'Could not read your Letterboxd ratings, so nothing more was changed. Letterboxd may have changed its pages.');
      }
      all.push(...films);
      path = next;
    }
    return all;
  }

  /** Letterboxd film slug for a play, or null if Letterboxd does not have the film. */
  async resolveSlug(play, username) {
    for (const path of [play.tmdb && `/tmdb/${play.tmdb}/`, play.imdb && `/imdb/${play.imdb}/`]) {
      if (!path) continue;
      const { url } = await this.gotoSignedIn(path, username);
      const slug = url.match(/\/film\/([^/]+)\//)?.[1];
      if (slug) return slug;
    }
    return null;
  }

  /** Send rows through Letterboxd's own CSV importer. */
  async importCsv(csv, count, username) {
    const { origin } = await this.gotoSignedIn('/import/', username);
    if (!await call('run', 'uploadCsv', csv)) {
      throw new SyncError('layout', 'Could not find the upload box on Letterboxd\'s import page.');
    }
    await this.settle((s) => s.origin !== origin);

    const ready = await this.pollImport((s) => s.films > 0 && s.canSubmit, 'Letterboxd did not finish matching the films.');
    if (ready.films > count) {
      throw new SyncError('layout', 'Letterboxd\'s import page listed more films than were sent, so nothing was added.');
    }
    this.checkCancelled();
    await call('run', 'submitImport');
    const { saved } = await this.pollImport((s) => s.saved !== null, 'Letterboxd did not confirm the import.');
    console.log(`Letterboxd import: ${count} sent (${csv.slice(0, csv.indexOf('\n'))}), ${ready.matched} matched, ${saved} saved${ready.error && `, message: ${ready.error.slice(0, 200)}`}`);
    return saved;
  }

  /** Every film slug in the watchlist, or null if some could not be seen. */
  async readWatchlist(username, onProgress) {
    const slugs = new Set();
    let path = `/${username}/watchlist/`;
    let total;
    for (let page = 1; path; page++) {
      onProgress(page);
      await this.gotoSignedIn(path, username);
      const result = await call('run', 'scrapeWatchlist');
      for (const slug of result.slugs) slugs.add(slug);
      total ??= result.total;
      path = result.next;
    }
    return slugs.size === total ? slugs : null;
  }

  /** What the film page says once its buttons have loaded. */
  async isInWatchlist(slug, username) {
    await this.gotoSignedIn(`/film/${slug}/`, username);
    const deadline = Date.now() + 20000;
    let absentSince = null;
    while (Date.now() < deadline) {
      this.checkCancelled();
      const listed = await call('run', 'watchlistButton', false).catch(() => null);
      if (listed) return true;
      // The button says "add" until the page knows better, so only believe it when it stays.
      absentSince = listed === false ? absentSince ?? Date.now() : null;
      if (absentSince && Date.now() - absentSince > 3000) return false;
      await sleep(500);
    }
    throw new SyncError('layout', 'Could not find the watchlist button on Letterboxd.');
  }

  /** Returns true if the film was in the watchlist and is now gone from it. */
  async removeFromWatchlist(slug, username) {
    if (!await this.isInWatchlist(slug, username)) return false;
    await call('run', 'watchlistButton', true);
    await sleep(2000); // let the page save it
    if (await this.isInWatchlist(slug, username)) throw new SyncError('layout', 'Letterboxd kept the film in the watchlist.');
    return true;
  }

  async pollImport(done, timeoutMessage) {
    const deadline = Date.now() + MATCH_TIMEOUT;
    while (Date.now() < deadline) {
      this.checkCancelled();
      const state = await call('run', 'importState').catch((error) => {
        if (error instanceof SyncError) throw error;
        return null;
      });
      if (state && done(state)) return state;
      if (state?.error) throw new SyncError('import', `Letterboxd reported: ${state.error.slice(0, 200)}`);
      await sleep(700);
    }
    throw new SyncError('import', timeoutMessage);
  }
}
