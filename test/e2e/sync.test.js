import { execFileSync } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import { films, logged, sleep, startService, statuses, watch } from './service.js';

const day = (n) => `2025-${String(1 + Math.floor(n / 28)).padStart(2, '0')}-${String(1 + (n % 28)).padStart(2, '0')}`;
const history = [
  watch(1, '2025-03-10T23:30:00.000Z'), // already logged, on the Paris date (11 March)
  watch(1, '2025-03-10T21:00:00.000Z'), // the evening before: a separate, new watch
  watch(2, '2025-04-02T18:00:00.000Z', 'Gisaengchung'), // logged under another title
  watch(3, '2025-04-05T18:00:00.000Z'), // logged a day later by hand
  watch(4, '2025-04-09T10:00:00.000Z'), watch(4, '2025-04-09T18:00:00.000Z'), // twice in a day
  watch(777, '2025-04-20T18:00:00.000Z'), // not on Letterboxd
  watch(null, '2025-04-21T18:00:00.000Z', 'No ids'),
  ...Array.from({ length: 60 }, (_, i) => watch(100 + i, `${day(i * 3)}T18:00:00.000Z`)),
  watch(1, '2024-01-05T18:00:00.000Z'), // outside the period
];
const diary = [
  logged(1, '2025-03-11', 1), logged(2, '2025-04-02', 2), logged(3, '2025-04-06', 3),
  ...Array.from({ length: 55 }, (_, i) => logged(100 + i, day(i * 3), 10 + i)), // spans two diary pages
];
const from = '2025-01-01';
const to = '2025-12-31';

test('connecting, past periods and new watches', async (t) => {
  const { app, act, state, mock, until, job } = await startService(t, 'sync');
  await mock({ films, history, diary });

  await t.test('refuses cross-site and foreign-host requests', async () => {
    assert.equal((await act('syncNow', {}, { Origin: 'https://evil.example' })).status, 403);
    assert.equal((await fetch(`${app.replace('localhost', '127.0.0.1')}/api/state`)).status, 200);
    const out = execFileSync('curl', ['-s', '-o', '/dev/null', '-w', '%{http_code}', '-H', 'Host: evil.example', `${app}/api/state`]);
    assert.equal(String(out), '403');
  });

  await t.test('connects Trakt with a device code', async () => {
    await act('connectTrakt');
    assert.equal((await state()).device.userCode, 'ABCD1234');
    const s = await until((x) => x.trakt?.username === 'sam' && !x.device, 'Trakt login');
    assert.equal(s.settings.timeZone, 'Europe/Paris');
    assert.doesNotMatch(JSON.stringify(s), /hidden-secret|access1|refresh1/);
  });

  await t.test('connects Letterboxd once the user signs in', async () => {
    await act('connectLetterboxd');
    await until((s) => s.job?.needsBrowser, 'browser view');
    await sleep(3000);
    assert.equal((await state()).letterboxd, null);
    await mock({ loggedIn: true });
    // The page only learns of the login on its next load, as after submitting the real form.
    await act('cancel');
    await until((s) => s.job.state !== 'running', 'cancel');
    const s = await job('connectLetterboxd');
    assert.equal(s.letterboxd.username, 'Sam');
    assert.ok(s.syncSince);
  });

  await t.test('preview finds duplicates and changes nothing', async () => {
    const s = await job('preview', { from, to });
    assert.equal(s.job.state, 'done', JSON.stringify(s.job));
    assert.deepEqual(statuses(s), { existing: 58, new: 8, 'no-id': 1 });
    assert.equal((await mock()).diary.length, diary.length);
  });

  await t.test('import adds only what is missing', async () => {
    const { preview } = await state();
    const s = await job('importSelected', { keys: preview.items.map((i) => i.play.key) });
    assert.equal(s.job.state, 'done', JSON.stringify(s.job));
    assert.deepEqual(statuses(s), { existing: 58, added: 7, failed: 1, 'no-id': 1 });
    const after = (await mock()).diary;
    assert.equal(after.length, diary.length + 7);
    assert.equal(new Set(after.map((e) => e.slug + e.date)).size, after.length);
    const heat = after.filter((e) => e.slug === 'heat').map((e) => e.date).sort();
    assert.deepEqual(heat, ['2025-03-10', '2025-03-11']);
    assert.equal(after.filter((e) => e.slug === 'paris-texas').length, 1);
    const log = await (await fetch(`${app}/api/activity`)).json();
    assert.equal(log.filter((i) => i.status === 'synced').length, 7);
    assert.equal(log.filter((i) => i.title.startsWith('Paris')).length, 1);
  });

  await t.test('running the same period again adds nothing', async () => {
    const s = await job('preview', { from, to });
    assert.deepEqual(statuses(s), { existing: 65, new: 1, 'no-id': 1 }); // the 1 is not on Letterboxd
  });

  await t.test('entries deleted from Letterboxd are not offered as new', async () => {
    const m = await mock();
    await mock({ diary: m.diary.filter((e) => e.slug !== 'paris-texas') });
    assert.equal(statuses(await job('preview', { from, to })).removed, 1);
  });

  await t.test('syncs a new watch, then leaves Letterboxd alone', async () => {
    const size = (await mock()).diary.length;
    // Yesterday's logged watch of the same film must not hide today's.
    await mock({ history: [watch(3, new Date().toISOString()), watch(3, new Date(Date.now() - 86400000).toISOString()), ...history], activity: 2 });
    const yesterday = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris' }).format(Date.now() - 86400000);
    await mock({ diary: [...(await mock()).diary, logged(3, yesterday, 900)] });
    const s = await job('syncNow');
    assert.deepEqual([s.lastSync.added, s.lastSync.failed], [1, 0], JSON.stringify(s.job));
    assert.equal((await mock()).diary.length, size + 2);
    await mock({ hits: [] });
    await job('syncNow');
    assert.deepEqual((await mock()).hits, []);
  });
});
