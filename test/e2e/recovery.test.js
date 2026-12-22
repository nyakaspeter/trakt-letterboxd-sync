import test from 'node:test';
import assert from 'node:assert/strict';
import { films, logged, startService, watch } from './service.js';

test('problems and recovery', async (t) => {
  const service = await startService(t, 'recovery');
  const { act, mock, until, job, connect, restart } = service;
  const base = [watch(1, '2025-03-10T18:00:00.000Z')];
  const now = () => new Date().toISOString();
  await mock({ films, history: base, diary: [logged(1, '2025-03-10', 1), logged(1, now().slice(0, 10), 2)] });
  await connect();

  await t.test('adds nothing when the diary cannot be read', async () => {
    await mock({ broken: true, history: [watch(2, now()), ...base] });
    const s = await job('syncNow');
    assert.equal(s.attention.code, 'layout');
    assert.equal((await mock()).diary.length, 2);
    await mock({ broken: false });
  });

  await t.test('shows the browser for a human check and carries on afterwards', async () => {
    await mock({ challenge: true });
    await act('syncNow');
    await until((s) => s.job?.needsBrowser, 'human check', 40);
    await mock({ challenge: false });
    await act('cancel');
    await until((s) => s.job.state !== 'running', 'cancel');
    const s = await job('syncNow');
    assert.equal(s.lastSync.added, 1);
    assert.equal(s.attention, null);
  });

  await t.test('survives a restart and renews a rejected Trakt token', async () => {
    const saved = await mock();
    await restart();
    await mock({ ...saved, history: [watch(4, now()), ...saved.history], tokenCount: saved.tokenCount + 10 });
    const s = await job('syncNow');
    assert.equal(s.job.state, 'done', JSON.stringify(s.job));
    assert.equal(s.lastSync.added, 1);
  });

  await t.test('reports being signed out of Letterboxd', async () => {
    await mock({ loggedIn: false, history: [watch(3, now()), ...(await mock()).history] });
    assert.equal((await job('syncNow')).attention.code, 'letterboxd-auth');
  });
});
