import test from 'node:test';
import assert from 'node:assert/strict';
import { films, logged, startService, statuses, watch } from './service.js';

const from = '2025-01-01';
const to = '2025-12-31';

test('ratings', async (t) => {
  const { mock, job, connect } = await startService(t, 'ratings');
  const tracked = [100, 101, 102, 103];
  await mock({
    films,
    history: tracked.map((n) => watch(n, `2025-02-0${n - 99}T18:00:00.000Z`)),
    diary: tracked.map((n) => logged(n, `2025-02-0${n - 99}`, n)),
  });
  await connect();
  const now = new Date().toISOString();
  const rate = (tmdb, rating, at = now) => ({ rating, rated_at: at, type: 'movie', movie: { ids: { trakt: tmdb } } });
  const before = await mock();
  const byHand = before.diary.find((e) => e.slug === 'film-101');
  byHand.rating = 4;
  const count = before.diary.length;
  await mock({ diary: before.diary, filmRatings: { 'film-101': 4, 'film-103': 5 } });

  // Rated after the watch was synced: the existing entry gets it. 101 and 103 were rated by hand.
  await mock({ ratings: [rate(100, 9), rate(101, 9), rate(103, 9), rate(102, 9, '2025-06-01T00:00:00.000Z')] });
  let s = await job('syncNow');
  assert.deepEqual([s.lastSync.rated, s.lastSync.added], [1, 0], JSON.stringify(s.job));
  const ratings = async () => Object.fromEntries((await mock()).diary.filter((e) => /film-10[0-3]/.test(e.slug)).map((e) => [e.slug, e.rating]));
  assert.deepEqual(await ratings(), { 'film-100': 9, 'film-101': 4, 'film-102': undefined, 'film-103': undefined });

  // Changed on Trakt later: ours to update.
  await mock({ ratings: [rate(100, 6), rate(101, 9), rate(103, 9), rate(102, 9, '2025-06-01T00:00:00.000Z')] });
  s = await job('syncNow');
  assert.equal(s.lastSync.rated, 1);
  assert.equal((await ratings())['film-100'], 6);
  await mock({ hits: [] });
  await job('syncNow');
  assert.deepEqual((await mock()).hits, []);

  // Older ratings come with a period check, and only once confirmed.
  s = await job('preview', { from, to });
  const rateItems = s.preview.items.filter((i) => i.status === 'rate');
  assert.deepEqual(rateItems.map((i) => [i.play.title, i.rating]), [['Film 102', 9]]);
  assert.equal(s.preview.items.find((i) => i.play.title === 'Film 101').kept, 4);
  s = await job('importSelected', { keys: [rateItems[0].play.key] });
  assert.equal(statuses(s).rated, 1);
  assert.equal((await ratings())['film-102'], 9);

  // A new watch arrives together with its rating.
  await mock({ history: [watch(102, now), ...(await mock()).history], ratings: [rate(102, 10), rate(100, 6)] });
  s = await job('syncNow');
  assert.equal(s.lastSync.added, 1);
  const after = (await mock()).diary;
  assert.deepEqual(after.filter((e) => e.slug === 'film-102').map((e) => e.rating).sort(), [10, 9]);
  assert.equal(after.length, count + 1);

  // Watched now, rated later: added unrated at once, then the same entry gets the rating.
  await mock({ history: [watch(104, now), ...(await mock()).history] });
  s = await job('syncNow');
  assert.deepEqual([s.lastSync.added, s.lastSync.failed], [1, 0], JSON.stringify(s.job));
  await mock({ ratings: [rate(104, 8), rate(102, 10), rate(100, 6)] });
  s = await job('syncNow');
  assert.deepEqual([s.lastSync.added, s.lastSync.rated], [0, 1], JSON.stringify(s.job));
  assert.deepEqual((await mock()).diary.filter((e) => e.slug === 'film-104').map((e) => e.rating), [8]);

  // A rated and an unrated new watch in one run.
  await mock({ history: [watch(105, now), watch(106, now), ...(await mock()).history], ratings: [rate(105, 7), rate(104, 8), rate(102, 10), rate(100, 6)] });
  s = await job('syncNow');
  assert.deepEqual([s.lastSync.added, s.lastSync.failed], [2, 0], JSON.stringify(s.job));
  const pair = (await mock()).diary.filter((e) => /film-10[56]/.test(e.slug)).map((e) => [e.slug, e.rating]);
  assert.deepEqual(Object.fromEntries(pair), { 'film-105': 7, 'film-106': undefined });

  // An unreadable ratings list must stop the run, not count as "nothing rated".
  await mock({ broken: true, ratings: [rate(100, 3)] });
  s = await job('syncNow');
  assert.equal(s.attention.code, 'layout');
  assert.equal((await ratings())['film-100'], 6);
});
