// The sync itself: Trakt plays and ratings -> duplicate check -> Letterboxd importer -> verification.
import {
  attachRatings, chunk, classify, diaryPeriods, hasId, mayRate, newEntriesCsv, normTitle, normalizePlays,
  ratingsCsv, withNeighbours,
} from './core.js';
import { get, set } from './store.js';
import { moviesActivity, movieHistory, movieRatings } from './trakt.js';
import { LetterboxdSession } from './letterboxd.js';
import { SyncError } from './errors.js';

const MAX_ATTEMPTS = 3;
const IMPORT_CHUNK = 200;
const FILM_BY_FILM = 15; // above this, reading the whole watchlist first is quicker
const EMPTY = { added: [], existing: [], failed: [], rated: [], unlisted: 0 };

const isHandled = (play, ledger) => play.historyIds.some((id) => (
  ['synced', 'existing'].includes(ledger[id]?.status) || ledger[id]?.attempts >= MAX_ATTEMPTS
));

function record(plays, status, { reason, ratings } = {}) {
  const ledger = get('ledger');
  const at = Date.now(); // one time for all of them, so the activity can order it by watch date
  for (const play of plays) {
    for (const id of play.historyIds) {
      // Checking again later finds our own entry in the diary. It is still ours.
      const kept = status === 'existing' && ledger[id]?.status === 'synced' ? 'synced' : status;
      const rating = ratings?.get(play) ?? ledger[id]?.rating;
      ledger[id] = {
        status: kept, title: play.title, year: play.year, date: play.date, at,
        ...(rating && { rating }),
        ...(status === 'failed' && { reason, attempts: (ledger[id]?.attempts ?? 0) + 1 }),
      };
    }
  }
  set({ ledger });
}

/** Remember that a film's Trakt rating was dealt with, or that writing it did not work. */
function recordRating(play, done) {
  const ratedFilms = get('ratedFilms');
  const last = ratedFilms[play.filmId];
  const attempts = last?.rating === play.rating ? last.attempts : 0;
  ratedFilms[play.filmId] = { rating: play.rating, done, attempts: attempts + (done ? 0 : 1) };
  set({ ratedFilms });
}

const isRatingHandled = (play, ratedFilms) => {
  const last = ratedFilms[play.filmId];
  return last?.rating === play.rating && (last.done || last.attempts >= MAX_ATTEMPTS);
};

async function allPlays(progress) {
  progress('Reading your Trakt history');
  const settings = get('settings');
  const timeZone = settings.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const plays = normalizePlays(
    await movieHistory((n) => progress(`Reading your Trakt history: ${n} watches`)), timeZone,
  );
  return settings.syncRatings ? attachRatings(plays, await movieRatings(), timeZone) : plays;
}

/** Compare plays with the diary. `all` is the whole Trakt history that `plays` came from. */
async function checkDiary(session, plays, all, progress) {
  const { username } = get('letterboxd');
  const { windowDays } = get('settings');
  const candidates = withNeighbours(plays, all, windowDays);
  const diary = await session.readDiary(
    username, diaryPeriods(candidates, windowDays),
    (i, n) => progress('Reading your Letterboxd diary', i, n),
  );
  const { existing, fresh } = await classify(candidates, diary, windowDays, makeResolver(session, username, progress));
  const wanted = new Set(plays);
  return { diary, existing: existing.filter((e) => wanted.has(e.play)), fresh: fresh.filter((p) => wanted.has(p)) };
}

function makeResolver(session, username, progress) {
  return async (play) => {
    if (!hasId(play)) return null;
    const slugs = get('slugs');
    const key = play.tmdb ? `tmdb:${play.tmdb}` : `imdb:${play.imdb}`;
    if (!slugs[key]) {
      progress(`Looking up ${play.title}`);
      const slug = await session.resolveSlug(play, username);
      if (!slug) return null;
      slugs[key] = slug;
      set({ slugs });
    }
    return slugs[key];
  };
}

/**
 * Decide which ratings may be written. Returns play -> { slug, write, kept }, where `kept` is the
 * user's own Letterboxd rating that stands in the way. `lookUp` finds the exact film for new plays;
 * a preview goes by title and year instead, which is quick enough for long periods.
 */
async function planRatings(session, { diary, existing, fresh }, progress, lookUp) {
  const plan = new Map();
  const updates = existing.filter(({ play, entry }) => play.rating && entry.rating !== play.rating);
  const additions = fresh.filter((p) => p.rating && hasId(p));
  if (!updates.length && !additions.length) return plan;

  const films = await session.readFilmRatings(
    get('letterboxd').username, diary.length > 0, (page) => progress(`Reading your Letterboxd ratings: page ${page}`),
  );
  const bySlug = new Map(films.map((f) => [f.slug, f]));
  const byTitle = new Map(films.map((f) => [`${normTitle(f.title)} ${f.year}`, f]));
  const sentRatings = get('sentRatings');
  const { replaceRatings } = get('settings');
  const decide = (play, slug, entryRating) => {
    const filmRating = bySlug.get(slug)?.rating;
    const write = mayRate(play.rating, { entryRating, filmRating, sentRating: sentRatings[slug], replace: replaceRatings });
    plan.set(play, { slug, write, kept: write ? null : entryRating || filmRating });
  };
  for (const { play, entry } of updates) decide(play, entry.slug, entry.rating);
  for (const play of additions) {
    decide(play, lookUp ? await lookUp(play) : byTitle.get(`${normTitle(play.title)} ${play.year}`)?.slug, null);
  }
  return plan;
}

async function withSession(options, fn) {
  const session = new LetterboxdSession(options);
  try {
    return await fn(session);
  } finally {
    await session.close();
  }
}

/** Check written ratings against a fresh diary read. Returns the plays whose rating arrived. */
function confirmRatings(items, diary) {
  const sentRatings = get('sentRatings');
  const arrived = new Map();
  for (const { play, slug, date } of items) {
    const ok = diary.some((e) => e.slug === slug && e.date === date && e.rating === play.rating);
    recordRating(play, ok);
    if (!ok) continue;
    sentRatings[slug] = play.rating;
    arrived.set(play, play.rating);
  }
  set({ sentRatings });
  return arrived;
}

/**
 * Add the plays in `add` that are missing from the diary, and rate the plays in `rate` that are in it.
 * Always re-reads the diary first.
 */
async function push(session, { add, rate }, all, progress) {
  const { username } = get('letterboxd');
  const adding = new Set(add);
  const rating = new Set(rate);
  const check = await checkDiary(session, [...new Set([...add, ...rate])], all, progress);
  const { diary } = check;
  const existing = check.existing.filter((e) => adding.has(e.play)).map((e) => e.play);
  const fresh = check.fresh.filter((p) => adding.has(p));
  const rateable = check.existing.filter((e) => rating.has(e.play));
  record(existing, 'existing');
  queueUnlist(check.existing.filter((e) => adding.has(e.play)).map((e) => e.entry.slug));

  const added = [];
  const rated = [];
  const failed = fresh.filter((p) => !hasId(p));
  record(failed, 'failed', { reason: 'Trakt has no TMDB or IMDb ID for this film.' });

  const resolve = makeResolver(session, username, progress);
  const plan = await planRatings(session, { diary, existing: rateable, fresh }, progress, resolve);
  const writes = (play) => plan.get(play)?.write;

  // New entries, with their ratings
  const sendable = fresh.filter(hasId);
  const known = new Set(diary.map((e) => e.id));
  let sent = 0;
  // Unrated films go separately, so that no row has an empty rating.
  const batches = [sendable.filter(writes), sendable.filter((p) => !writes(p))].flatMap((list) => chunk(list, IMPORT_CHUNK));
  for (const batch of batches) {
    progress('Adding films to Letterboxd', sent, sendable.length);
    const ratings = new Map(batch.filter(writes).map((p) => [p, p.rating]));
    const saved = await session.importCsv(newEntriesCsv(batch, ratings), batch.length, username);
    sent += batch.length;

    const { missing, after } = await findMissing(session, batch, known, progress);
    const arrived = batch.filter((p) => !missing.includes(p));
    const confirmed = confirmRatings(
      arrived.filter(writes).map((play) => ({ play, slug: plan.get(play).slug, date: play.date })), after,
    );
    record(arrived, 'synced', { ratings: confirmed });
    const reason = saved ? 'Letterboxd did not add this film. It may not be in its database.' : 'Letterboxd did not save the import.';
    record(missing, 'failed', { reason });
    // A later success replaces the reason in the ledger, so keep it in the log.
    for (const p of missing) console.error(`Not added: ${p.title} (${p.year}), ${p.date}, tmdb ${p.tmdb}, imdb ${p.imdb}: ${reason}`);
    if (get('settings').cleanWatchlist) {
      const slugs = [];
      for (const play of arrived) slugs.push(await resolve(play));
      queueUnlist(slugs);
    }
    added.push(...arrived);
    failed.push(...missing);
  }

  // Ratings for entries that were already there
  const updates = rateable.filter((e) => writes(e.play) && hasId(e.play));
  for (const batch of chunk(updates, IMPORT_CHUNK)) {
    progress('Adding ratings to Letterboxd');
    await session.importCsv(ratingsCsv(batch), batch.length, username);
    const after = await session.readDiary(
      username, diaryPeriods(batch.map((u) => u.entry), 0), (i, n) => progress('Checking the result', i, n),
    );
    const confirmed = confirmRatings(batch.map(({ play, entry }) => ({ play, slug: entry.slug, date: entry.date })), after);
    record([...confirmed.keys()], 'existing', { ratings: confirmed });
    rated.push(...confirmed.keys());
  }

  // Nothing left to do for ratings that match, are kept, or have no diary entry to go to.
  const attempted = new Set([...sendable.filter(writes), ...updates.map((u) => u.play)]);
  for (const play of rate) if (!attempted.has(play)) recordRating(play, true);
  return { ...EMPTY, added, existing, failed, rated };
}

/** Remember films to take off the watchlist, so an interruption cannot lose them. */
function queueUnlist(slugs) {
  if (!get('settings').cleanWatchlist) return;
  const unlist = get('unlist');
  for (const slug of slugs) if (slug) unlist[slug] ??= 0;
  set({ unlist });
}

const hasUnlist = () => get('settings').cleanWatchlist && Object.keys(get('unlist')).length > 0;

/** Take queued films off the watchlist. Returns how many were on it. */
async function cleanWatchlist(session, progress) {
  if (!hasUnlist()) return 0;
  const { username } = get('letterboxd');
  const settle = (slug, attempts) => {
    const unlist = get('unlist');
    if (attempts && attempts < MAX_ATTEMPTS) unlist[slug] = attempts;
    else delete unlist[slug];
    set({ unlist });
  };
  let queue = Object.keys(get('unlist'));
  if (queue.length > FILM_BY_FILM) {
    const listed = await session.readWatchlist(username, (page) => progress(`Reading your watchlist: page ${page}`));
    if (listed) {
      for (const slug of queue) if (!listed.has(slug)) settle(slug);
      queue = queue.filter((slug) => listed.has(slug));
    }
  }
  let removed = 0;
  for (const [i, slug] of queue.entries()) {
    progress('Updating your watchlist', i, queue.length);
    try {
      if (await session.removeFromWatchlist(slug, username)) removed++;
      settle(slug);
    } catch (error) {
      if (!(error instanceof SyncError) || error.code !== 'layout') throw error;
      console.error(`Watchlist, ${slug}: ${error.message}`);
      settle(slug, get('unlist')[slug] + 1);
    }
  }
  return removed;
}

/** Re-read the diary and find the plays that did not arrive. Adds what it saw to `known`. */
async function findMissing(session, batch, known, progress) {
  const { username } = get('letterboxd');
  const periods = diaryPeriods(batch, 0);
  let missing = batch;
  let after = [];
  for (let attempt = 0; attempt < 2 && missing.length; attempt++) {
    if (attempt) await new Promise((r) => { setTimeout(r, 5000); });
    after = await session.readDiary(username, periods, (i, n) => progress('Checking the result', i, n));
    const arrived = after.filter((e) => !known.has(e.id));
    const byDate = Map.groupBy(arrived, (e) => e.date);
    const sentByDate = Map.groupBy(batch, (p) => p.date);
    // Only days that came up short need the slower film-by-film check.
    const short = batch.filter((p) => (byDate.get(p.date)?.length ?? 0) < sentByDate.get(p.date).length);
    missing = (await classify(short, arrived, 0, makeResolver(session, username, progress))).fresh;
  }
  for (const entry of after) known.add(entry.id);
  return { missing, after };
}

/** New watches and ratings since connecting. Leaves Letterboxd alone when Trakt has nothing new. */
export async function syncNew({ force, progress, ...sessionOptions }) {
  const activity = await moviesActivity();
  if (!force && activity === get('lastMoviesActivity') && !hasUnlist()) return null;

  const since = Date.parse(get('syncSince'));
  const ledger = get('ledger');
  const ratedFilms = get('ratedFilms');
  const all = await allPlays(progress);
  const add = all.filter((p) => Date.parse(p.watchedAt) >= since && !isHandled(p, ledger));
  const rate = all.filter((p) => p.rating && Date.parse(p.ratedAt) >= since && !isRatingHandled(p, ratedFilms));
  if (!add.length && !rate.length && !hasUnlist()) {
    set({ lastMoviesActivity: activity });
    return EMPTY;
  }
  return withSession(sessionOptions, async (session) => {
    const result = add.length || rate.length ? await push(session, { add, rate }, all, progress) : EMPTY;
    // Leaving the marker unset makes the next run retry failures, up to MAX_ATTEMPTS.
    const handled = get('ratedFilms');
    if (!result.failed.length && rate.every((p) => isRatingHandled(p, handled))) set({ lastMoviesActivity: activity });
    return { ...result, unlisted: await cleanWatchlist(session, progress) };
  });
}

/** Work out what a past period would add, without changing Letterboxd. */
export async function previewPeriod({ from, to, progress, ...sessionOptions }) {
  const all = await allPlays(progress);
  const plays = all.filter((p) => p.date >= from && p.date <= to);
  const items = !plays.length ? [] : await withSession(sessionOptions, async (session) => {
    const ledger = get('ledger');
    const check = await checkDiary(session, plays, all, progress);
    const { existing } = check;
    const plan = await planRatings(session, check, progress, null);
    const entries = new Map(existing.map(({ play, entry }) => [play, entry]));
    return plays.map((play) => {
      const rating = plan.get(play);
      let status = 'new';
      if (entries.has(play)) status = rating?.write && hasId(play) ? 'rate' : 'existing';
      else if (!hasId(play)) status = 'no-id';
      else if (play.historyIds.some((id) => ledger[id]?.status === 'synced')) status = 'removed';
      return {
        play, status, diaryDate: entries.get(play)?.date ?? null,
        rating: rating?.write ? play.rating : null, kept: rating?.kept ?? null,
      };
    });
  });
  set({ preview: { from, to, at: Date.now(), items } });
  return items;
}

export async function importPreview({ keys, progress, ...sessionOptions }) {
  const preview = get('preview');
  const requested = new Set(keys);
  const pick = (statuses) => new Set(preview.items
    .filter((i) => requested.has(i.play.key) && statuses.includes(i.status)).map((i) => i.play.key));
  const toAdd = pick(['new', 'removed', 'failed']);
  const toRate = pick(['rate']);
  const all = await allPlays(progress);
  const add = all.filter((p) => toAdd.has(p.key));
  const rate = all.filter((p) => p.rating && (toRate.has(p.key) || toAdd.has(p.key)));
  if (!add.length && !rate.length) return EMPTY;
  return withSession(sessionOptions, async (session) => {
    const result = await push(session, { add, rate }, all, progress);
    showResult(preview, toRate, result);
    return { ...result, unlisted: await cleanWatchlist(session, progress) };
  });
}

function showResult(preview, toRate, result) {
  const status = new Map([
    ...[...toRate].map((key) => [key, 'rate-failed']),
    ...result.rated.map((p) => [p.key, 'rated']),
    ...result.existing.map((p) => [p.key, 'existing']),
    ...result.added.map((p) => [p.key, 'added']),
    ...result.failed.map((p) => [p.key, 'failed']),
  ]);
  for (const item of preview.items) item.status = status.get(item.play.key) ?? item.status;
  set({ preview });
}
