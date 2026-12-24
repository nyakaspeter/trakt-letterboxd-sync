import test from 'node:test';
import assert from 'node:assert/strict';
import {
  attachRatings, classify, diaryPeriods, mayRate, newEntriesCsv, normalizePlays, ratingsCsv, withNeighbours,
} from '../server/core.js';

let nextId = 1;
const watch = (title, watched_at, trakt = title.length * 1000, year = 2020) => ({
  id: nextId++, watched_at, movie: { title, year, ids: { trakt, tmdb: trakt + 1, imdb: `tt${trakt}` } },
});
const entry = (id, slug, date, title = slug, year = 1900) => ({ id, slug, date, title, year });
const slugIs = (slug) => async () => slug;
const never = async () => { throw new Error('should not look up a film'); };

test('uses the local calendar date, not the UTC one', () => {
  const [play] = normalizePlays([watch('Heat', '2026-05-02T02:30:00.000Z')], 'America/New_York');
  assert.equal(play.date, '2026-05-01');
});

test('collapses repeat scrobbles on one day and flags later days as rewatches', () => {
  const plays = normalizePlays([
    watch('Heat', '2026-05-09T20:00:00.000Z'),
    watch('Heat', '2026-05-01T21:00:00.000Z'),
    watch('Heat', '2026-05-01T20:00:00.000Z'),
  ], 'UTC');
  assert.deepEqual(plays.map((p) => [p.date, p.historyIds.length, p.rewatch]), [['2026-05-01', 2, false], ['2026-05-09', 1, true]]);
});

test('ignores watches with an unknown date', () => {
  assert.equal(normalizePlays([watch('Heat', '1970-01-01T00:00:00.000Z')], 'America/New_York').length, 0);
});

test('reads neighbouring months at month edges, and whole years for long periods', () => {
  assert.deepEqual(diaryPeriods([{ date: '2026-01-01' }], 1), ['2025/12', '2026/1']);
  assert.deepEqual(diaryPeriods(['01', '03', '05', '07'].map((m) => ({ date: `2026-${m}-15` })), 1), ['2026']);
});

test('no diary entry nearby means new, without a lookup', async () => {
  const plays = normalizePlays([watch('Heat', '2026-05-01T20:00:00.000Z')], 'UTC');
  const { fresh } = await classify(plays, [entry('1', 'heat', '2026-05-03')], 1, never);
  assert.equal(fresh.length, 1);
});

test('same title and year matches without a lookup', async () => {
  const plays = normalizePlays([watch('Amélie', '2026-05-01T20:00:00.000Z')], 'UTC');
  const { existing } = await classify(plays, [entry('1', 'amelie', '2026-05-01', 'Amelie', 2020)], 1, never);
  assert.equal(existing.length, 1);
});

test('different title still matches through the exact film ID', async () => {
  const plays = normalizePlays([watch('Gisaengchung', '2026-05-01T20:00:00.000Z')], 'UTC');
  const { existing } = await classify(plays, [entry('1', 'parasite-2019', '2026-05-01')], 1, slugIs('parasite-2019'));
  assert.equal(existing.length, 1);
});

test('a different film on the same day is not a duplicate', async () => {
  const plays = normalizePlays([watch('Heat', '2026-05-01T20:00:00.000Z')], 'UTC');
  const { fresh } = await classify(plays, [entry('1', 'ronin', '2026-05-01')], 1, slugIs('heat'));
  assert.equal(fresh.length, 1);
});

test('an entry logged one day off counts as the same watch', async () => {
  const plays = normalizePlays([watch('Heat', '2026-05-01T23:50:00.000Z')], 'UTC');
  const diary = [entry('1', 'heat', '2026-05-02')];
  assert.equal((await classify(plays, diary, 1, slugIs('heat'))).existing.length, 1);
  assert.equal((await classify(plays, diary, 0, slugIs('heat'))).fresh.length, 1);
});

test('one entry cannot hide two watches on consecutive days', async () => {
  const plays = normalizePlays([
    watch('Heat', '2026-05-01T20:00:00.000Z'), watch('Heat', '2026-05-02T20:00:00.000Z'),
  ], 'UTC');
  const { existing, fresh } = await classify(plays, [entry('1', 'heat', '2026-05-02')], 1, slugIs('heat'));
  assert.deepEqual([existing[0].play.date, fresh[0].date], ['2026-05-02', '2026-05-01']);
});

test('writes the CSV Letterboxd documents', () => {
  const plays = normalizePlays([watch('Paris, "Texas"', '2026-05-01T20:00:00.000Z', 7)], 'UTC');
  assert.equal(newEntriesCsv(plays, new Map([[plays[0], 7]])), 'tmdbID,imdbID,Title,Year,WatchedDate,Rewatch,Rating10\n8,tt7,"Paris, \\"Texas\\"",2020,2026-05-01,false,7\n');
  assert.equal(newEntriesCsv(plays, new Map()), 'tmdbID,imdbID,Title,Year,WatchedDate,Rewatch\n8,tt7,"Paris, \\"Texas\\"",2020,2026-05-01,false\n');
  // An update is addressed by the diary entry's own date, and leaves the rewatch flag alone.
  const csv = ratingsCsv([{ play: { ...plays[0], rating: 9 }, entry: { date: '2026-05-02' } }]);
  assert.equal(csv, 'tmdbID,imdbID,Title,Year,WatchedDate,Rating10\n8,tt7,"Paris, \\"Texas\\"",2020,2026-05-02,9\n');
});

test('a rewatch the day after a synced watch is judged together with it', async () => {
  const all = normalizePlays([
    watch('Heat', '2026-05-01T20:00:00.000Z'), watch('Heat', '2026-05-02T20:00:00.000Z'),
    watch('Heat', '2026-07-01T20:00:00.000Z'), watch('Ronin', '2026-05-02T20:00:00.000Z'),
  ], 'UTC');
  const today = all.find((p) => p.title === 'Heat' && p.date === '2026-05-02');
  const group = withNeighbours([today], all, 1);
  assert.deepEqual(group.map((p) => [p.title, p.date]), [['Heat', '2026-05-01'], ['Heat', '2026-05-02']]);
  const { fresh } = await classify(group, [entry('1', 'heat', '2026-05-01')], 1, slugIs('heat'));
  assert.deepEqual(fresh, [today]);
});

test('a rating goes to the watch it followed', () => {
  const plays = () => normalizePlays([
    watch('Heat', '2026-05-01T20:00:00.000Z'), watch('Heat', '2026-07-01T20:00:00.000Z'),
  ], 'UTC');
  const rate = (at) => attachRatings(plays(), [{ rating: 8, rated_at: at, movie: { ids: { trakt: 4000 } } }], 'UTC').map((p) => p.rating);
  assert.deepEqual(rate('2026-05-01T22:00:00.000Z'), [8, undefined]);
  assert.deepEqual(rate('2026-09-01T00:00:00.000Z'), [undefined, 8]);
  assert.deepEqual(rate('2025-01-01T00:00:00.000Z'), [8, undefined]);
});

test('ratings set by hand in Letterboxd are not replaced', () => {
  assert.equal(mayRate(8, {}), true);
  assert.equal(mayRate(8, { entryRating: 6 }), false);
  assert.equal(mayRate(8, { filmRating: 6 }), false);
  assert.equal(mayRate(8, { filmRating: 8 }), true);
  assert.equal(mayRate(8, { entryRating: 6, filmRating: 6, sentRating: 6 }), true);
  assert.equal(mayRate(8, { entryRating: 6, replace: true }), true);
});
