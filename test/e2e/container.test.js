import test from 'node:test';
import assert from 'node:assert/strict';
import { docker, IMAGE, startService } from './service.js';

test('starts with a data folder that only root can open, and again after being killed', async (t) => {
  const volume = 'tls-e2e-root-data';
  docker('volume', 'create', volume);
  // A file inside stops Docker from setting the owner itself.
  docker('run', '--rm', '-u', '0', '--entrypoint', 'sh', '-v', `${volume}:/data`, IMAGE, '-c', 'touch /data/x && chown 0:0 /data /data/x && chmod 000 /data');
  const { container, connect, kill } = await startService(t, 'container', ['-v', `${volume}:/data`]);
  t.after(() => docker('volume', 'rm', volume)); // after the container is gone

  assert.equal((await connect()).letterboxd.username, 'Sam'); // needs the display, Chromium and /data
  // Everything must run as the ordinary user, not root.
  const owners = docker('exec', container, 'sh', '-c', 'for p in /proc/[0-9]*; do echo "$(cat $p/comm) $(stat -c %U $p)"; done 2>/dev/null');
  assert.match(owners, /^chromium node$/m);
  assert.match(owners, /^Xvnc node$/m);
  assert.doesNotMatch(owners, /^(chromium|Xvnc|node|MainThread) root$/m);

  await kill();
  assert.equal((await connect()).letterboxd.username, 'Sam');
  assert.equal(docker('inspect', '-f', '{{.RestartCount}} {{.State.Running}}', container), '0 true');
});
