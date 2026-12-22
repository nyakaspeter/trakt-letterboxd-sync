import test from 'node:test';
import assert from 'node:assert/strict';
import { films, startService, watch } from './service.js';

test('watchlist', async (t) => {
  const { mock, job, state, act, connect } = await startService(t, 'watchlist');
  const tracked = Array.from({ length: 17 }, (_, i) => 100 + i);
  const history = tracked.map((n) => watch(n, `2025-02-${String(n - 99).padStart(2, '0')}T18:00:00.000Z`));
  const others = ['film-140', 'film-141', 'film-142', 'film-143', 'film-144'];
  await mock({ films, history, watchlist: ['film-100', ...others, 'film-105', 'heat'] });
  await connect();
  const watchlist = async () => (await mock()).watchlist.sort();

  await t.test('checking a period leaves the watchlist alone', async () => {
    await job('preview', { from: '2025-01-01', to: '2025-12-31' });
    assert.equal((await watchlist()).length, 8);
  });

  await t.test('a large import removes only its own films', async () => {
    const { preview } = await state();
    const s = await job('importSelected', { keys: preview.items.map((i) => i.play.key) });
    assert.deepEqual([s.lastSync.added, s.lastSync.unlisted], [17, 2], JSON.stringify(s.job));
    assert.deepEqual(await watchlist(), [...others, 'heat'].sort());
  });

  await t.test('a new watch is removed, and never added', async () => {
    const now = new Date().toISOString();
    await mock({ history: [watch(1, now), watch(2, now), ...history], activity: 2 });
    const s = await job('syncNow');
    assert.deepEqual([s.lastSync.added, s.lastSync.unlisted], [2, 1], JSON.stringify(s.job));
    assert.deepEqual(await watchlist(), others);
  });

  await t.test('stays untouched when turned off', async () => {
    const { settings } = await state();
    assert.equal(settings.cleanWatchlist, true);
    await act('saveSettings', { ...settings, cleanWatchlist: false });
    await mock({ history: [watch(140, new Date().toISOString()), ...(await mock()).history], activity: 3 });
    const s = await job('syncNow');
    assert.deepEqual([s.lastSync.added, s.lastSync.unlisted], [1, 0], JSON.stringify(s.job));
    assert.deepEqual(await watchlist(), others);
  });
});
