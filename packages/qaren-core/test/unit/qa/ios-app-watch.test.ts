// The watch says an app's process ended only when it did.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { AppEndedError, createIosAppWatch, processAlive } from '../../../dist/qa/ios-app-watch.js';

test(
  'a real process that is ended aborts the wait, once a read confirms it',
  { timeout: 20_000 },
  async (t) => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
    });
    t.after(() => child.kill('SIGKILL'));
    await once(child, 'spawn');
    const ends: number[] = [];
    let reads = 0;
    const watch = createIosAppWatch({
      read: async () => {
        reads++;
        return child.exitCode === null && child.signalCode === null ? child.pid : undefined;
      },
      onEnd: ({ endedAtMs }) => {
        ends.push(endedAtMs);
        assert.equal(
          watch.signal.aborted,
          false,
          'the end is noted before any wait is interrupted',
        );
      },
    });
    t.after(() => watch.pause());
    watch.follow('running');
    assert.equal(await watch.started(), child.pid);
    assert.equal(await watch.check(), undefined);
    assert.equal(reads, 1, 'a live process is not read again');

    const killedAt = Date.now();
    child.kill('SIGKILL');
    await once(child, 'exit');
    await once(watch.signal, 'abort');
    assert.ok(watch.signal.reason instanceof AppEndedError);
    assert.equal(watch.ended, watch.signal.reason);
    assert.equal(reads, 2);
    assert.equal(ends.length, 1);
    assert.ok(ends[0] >= killedAt && ends[0] <= killedAt + 2_000, `noted ${ends[0] - killedAt} ms`);
  },
);

test("a process of another user counts as alive, and one that is gone doesn't", async () => {
  // launchd belongs to root, so signal 0 is refused with EPERM.
  assert.equal(processAlive(1), true);
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  await once(child, 'exit');
  assert.equal(processAlive(child.pid!), false);
});

test('QaReN ending the app itself is not an end', async () => {
  let pid: number | undefined = 4_001;
  const watch = createIosAppWatch({ read: async () => pid, alive: (known) => known === pid });
  watch.follow('running');
  await watch.started();
  assert.equal(await watch.check(), undefined);
  watch.pause();
  pid = undefined;
  assert.equal(await watch.check(), undefined);
  assert.equal(watch.signal.aborted, false);
  pid = 4_002;
  watch.follow('running');
  assert.equal(await watch.started(), 4_002);
  watch.pause();
});
