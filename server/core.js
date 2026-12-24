// Pure sync logic: no browser APIs, so all of it is unit tested.

const DAY = 86400000;

/** Calendar date (YYYY-MM-DD) of an instant in a time zone. Letterboxd stores dates, Trakt stores UTC instants. */
export function localDate(iso, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date(iso));
  const get = (type) => parts.find((p) => p.type === type).value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

export function addDays(date, n) {
  return new Date(Date.parse(`${date}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
}

export function dayDiff(a, b) {
  return Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / DAY;
}

/**
 * Trakt history -> one play per film per local day, oldest first.
 * Letterboxd's importer merges same-film same-day rows, so repeat scrobbles collapse here too.
 */
export function normalizePlays(history, timeZone) {
  const byKey = new Map();
  const sorted = [...history].sort((a, b) => Date.parse(a.watched_at) - Date.parse(b.watched_at));
  for (const item of sorted) {
    const { movie } = item;
    // Trakt uses the 1970 epoch when the watch date is unknown. That is not a diary date.
    if (!movie || !(Date.parse(item.watched_at) >= Date.UTC(1970, 0, 3))) continue;
    const date = localDate(item.watched_at, timeZone);
    const key = `${movie.ids.trakt}:${date}`;
    const existing = byKey.get(key);
    if (existing) {
      existing.historyIds.push(String(item.id));
      continue;
    }
    byKey.set(key, {
      key,
      historyIds: [String(item.id)],
      watchedAt: item.watched_at,
      date,
      title: movie.title,
      year: movie.year ?? null,
      tmdb: movie.ids.tmdb ?? null,
      imdb: movie.ids.imdb ?? null,
      filmId: movie.ids.trakt,
    });
  }
  const seen = new Set();
  const plays = [...byKey.values()];
  for (const play of plays) {
    play.rewatch = seen.has(play.filmId);
    seen.add(play.filmId);
  }
  return plays;
}

/**
 * Add the other plays of the same films that compete for the same diary entries. Without them,
 * yesterday's logged watch would look like a match for today's rewatch.
 */
export function withNeighbours(plays, allPlays, windowDays) {
  const included = new Set(plays);
  const byFilm = Map.groupBy(allPlays, (p) => p.filmId);
  for (const play of included) { // also visits plays added along the way
    for (const other of byFilm.get(play.filmId) ?? []) {
      if (dayDiff(other.date, play.date) <= 2 * windowDays) included.add(other);
    }
  }
  return [...included].sort((a, b) => a.date.localeCompare(b.date));
}

/** Diary periods ("2026" or "2026/5") that must be read to check these plays for duplicates. */
export function diaryPeriods(plays, windowDays) {
  const months = new Set();
  for (const { date } of plays) {
    for (const d of [addDays(date, -windowDays), date, addDays(date, windowDays)]) {
      months.add(d.slice(0, 7));
    }
  }
  const byYear = Map.groupBy([...months].sort(), (m) => m.slice(0, 4));
  return [...byYear].flatMap(([year, list]) => (
    // A year listing has 50 entries a page, so it beats many separate months.
    list.length > 3 ? [year] : list.map((m) => `${year}/${Number(m.slice(5))}`)
  ));
}

export const normTitle = (s) => (s ?? '').normalize('NFKD').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/**
 * Split plays into those already in the diary and those that are new.
 *
 * Each diary entry can account for only one play, so genuine rewatches on neighbouring
 * days survive. Exact dates are matched before near ones. `resolveSlug(play)` returns the
 * Letterboxd film slug (or null); it is only called when a nearby entry makes it necessary.
 */
export async function classify(plays, diary, windowDays, resolveSlug) {
  const used = new Set();
  const result = new Map();
  const slugs = new Map();

  const near = (play) => diary.filter((e) => dayDiff(e.date, play.date) <= windowDays);

  for (const play of plays) {
    const entries = near(play);
    if (!entries.length) continue;
    const same = entries.find((e) => play.year && e.year === play.year
      && normTitle(play.title) !== '' && normTitle(e.title) === normTitle(play.title));
    slugs.set(play, same ? same.slug : await resolveSlug(play));
  }

  const match = (maxDiff) => {
    for (const play of plays) {
      if (result.has(play) || !slugs.get(play)) continue;
      const entry = near(play)
        .filter((e) => !used.has(e.id) && e.slug === slugs.get(play) && dayDiff(e.date, play.date) <= maxDiff)
        .sort((a, b) => dayDiff(a.date, play.date) - dayDiff(b.date, play.date))[0];
      if (entry) {
        used.add(entry.id);
        result.set(play, entry);
      }
    }
  };
  for (let diff = 0; diff <= windowDays; diff++) match(diff);

  return {
    existing: plays.filter((p) => result.has(p)).map((play) => ({ play, entry: result.get(play) })),
    fresh: plays.filter((p) => !result.has(p)),
  };
}

/** Quote per Letterboxd's import docs, which ask for backslash-escaped quotes. */
const csvField = (v) => (/[",\n\\]/.test(v) ? `"${v.replace(/"/g, '\\"')}"` : v);

const csv = (header, rows) => (
  `${[header, ...rows.map((row) => row.map((v) => csvField(String(v ?? ''))).join(','))].join('\n')}\n`
);

/** New diary entries. `ratings` maps a play to its 1-10 rating. Without any, the column is left out. */
export const newEntriesCsv = (plays, ratings) => csv(
  `tmdbID,imdbID,Title,Year,WatchedDate,Rewatch${ratings.size ? ',Rating10' : ''}`,
  plays.map((p) => [p.tmdb, p.imdb, p.title, p.year, p.date, p.rewatch, ...(ratings.size ? [ratings.get(p)] : [])]),
);

/** Ratings for existing entries, found by film and date. No Rewatch column, so that flag stays as it is. */
export const ratingsCsv = (updates) => csv(
  'tmdbID,imdbID,Title,Year,WatchedDate,Rating10',
  updates.map(({ play, entry }) => [play.tmdb, play.imdb, play.title, play.year, entry.date, play.rating]),
);

/**
 * Trakt rates films, Letterboxd rates diary entries. Give each rating to the watch it followed:
 * the last one on or before the day of rating, or the first watch if it was rated earlier.
 */
export function attachRatings(plays, ratings, timeZone) {
  const byFilm = Map.groupBy(plays, (p) => p.filmId);
  for (const { movie, rating, rated_at: ratedAt } of ratings) {
    const watches = byFilm.get(movie?.ids.trakt);
    if (!watches) continue;
    const day = localDate(ratedAt, timeZone);
    const target = watches.findLast((p) => p.date <= day) ?? watches[0];
    target.rating = rating;
    target.ratedAt = ratedAt;
  }
  return plays;
}

/** May a rating be written? Only over nothing, the same value, or a value this service wrote itself. */
export function mayRate(rating, { entryRating, filmRating, sentRating, replace }) {
  return replace || [entryRating, filmRating].every((r) => !r || r === rating || r === sentRating);
}

export const hasId = (play) => Boolean(play.tmdb || play.imdb);

export function chunk(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}
