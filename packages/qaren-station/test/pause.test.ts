// Intent: when the Mac cannot run safely the station stops taking work, names the cause, tells each
// waiting request once, and goes on by itself when the cause is gone.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { head, Mac } from './harness.ts';

const MAIN = fileURLToPath(new URL('../src/main.ts', import.meta.url));
const isPauseNote = (line: string): boolean => line.startsWith('<!-- qaren-station: pause ');

test('an unproven cleanup pauses the station and each waiting request hears it once', async (t) => {
  const mac = new Mac(t);
  const refuse = { code: 'BUILD_FAILED', phase: 'build' };
  mac.behave(10, { refuse, cleanupStuck: true });
  mac.label(10, head('a'), '2026-12-19T10:00:00Z');
  mac.label(20, head('b'), '2026-12-19T10:00:10Z');
  mac.label(30, head('c'), '2026-12-19T10:00:20Z');
  mac.start();
  for (const number of [20, 30]) {
    await mac.until(`a note on #${number}`, () => mac.comments(number).length > 0);
  }
  await mac.kill();
  mac.start();
  const before = mac.state()!.lastPollAt;
  await mac.until('a poll after the restart', () => mac.state()!.lastPollAt !== before);
  await mac.settled();

  assert.deepEqual(
    [mac.state()!.pause!.cause, mac.state()!.pause!.runId],
    ['cleanup-unproven', 'check-20261219T000001Z'],
  );
  assert.equal(mac.events('cleanup ').length, 1);
  assert.equal(mac.events('start ').length, 1);
  for (const number of [20, 30]) {
    assert.equal(mac.comments(number).filter(isPauseNote).length, 1);
    assert.equal(mac.pr(number).label, true);
  }

  rmSync(join(mac.root, 'stuck-check-20261219T000001Z'));
  execFileSync(process.execPath, [MAIN, 'resume', '--config', mac.config]);
  await mac.untilStage(20, 'done');
  await mac.untilStage(30, 'done');
  assert.equal(mac.state()!.pause, null);
});

test('killed after the pause note was sent, it is not sent again', async (t) => {
  const mac = new Mac(t);
  const refuse = { code: 'BUILD_FAILED', phase: 'build' };
  mac.behave(10, { refuse, cleanupStuck: true });
  mac.label(10, head('a'), '2026-12-19T10:00:00Z');
  mac.label(21, head('b'), '2026-12-19T10:00:10Z');
  mac.flag('hold-after-comment-21');
  mac.start();
  await mac.untilEvent('gh comment 21 posted');
  await mac.killBoth();
  mac.flag('hold-after-comment-21', false);
  mac.start();
  await mac.until('the note to be recorded', () => mac.jobs(21)[0]!.pauseNoted);
  await mac.settled();
  assert.deepEqual(mac.comments(21).map(isPauseNote), [true]);
});

test('a device that stays busy is tried ten times, then pauses the station', async (t) => {
  const mac = new Mac(t);
  // Asked for before there is a pause: it must not lift this one.
  execFileSync(process.execPath, [MAIN, 'resume', '--config', mac.config]);
  mac.flag('device-held');
  mac.label(12, head('a'));
  mac.start();
  await mac.until('the pause', () => mac.state()?.pause?.cause === 'device-busy');
  await mac.until('the note', () => mac.comments(12).length > 0);
  await mac.settled();
  assert.equal(mac.events('busy 12').length, 10);
  assert.deepEqual(mac.comments(12).map(isPauseNote), [true]);

  mac.flag('device-held', false);
  execFileSync(process.execPath, [MAIN, 'resume', '--config', mac.config]);
  await mac.untilStage(12, 'done');
});

test('a device that is busy for a moment costs no attempt', async (t) => {
  const mac = new Mac(t);
  mac.flag('device-held');
  mac.label(12, head('a'));
  mac.start();
  await mac.untilEvent('busy 12', 3);
  mac.flag('device-held', false);
  await mac.untilStage(12, 'done');
  assert.equal(mac.comments(12).length, 1);
});

const preflights: [string, RegExp, (mac: Mac, broken: boolean) => void][] = [
  ['a failed doctor check', /^qaren doctor: xcode$/, (mac, on) => mac.flag('doctor-fails', on)],
  ['a lost sign-in', /not signed in/, (mac, on) => mac.flag('signed-out', on)],
  [
    'a config that would push saved blocks',
    /keepBlocksLocal: true/,
    (mac, on) =>
      writeFileSync(
        join(mac.root, 'app.yaml'),
        `appId: com.rndevagent.testapp\nkeepBlocksLocal: ${!on}\n`,
      ),
  ],
  [
    'a default plan that does not say it is one',
    /must say default in its title/,
    (mac, on) =>
      writeFileSync(
        join(mac.root, 'default.md'),
        `# ${on ? 'Checkout' : 'Default plan'}\n\n- See "Home"\n`,
      ),
  ],
];
for (const [name, detail, set] of preflights) {
  test(`${name} holds the queue until it is fixed`, async (t) => {
    const mac = new Mac(t);
    set(mac, true);
    mac.label(12, head('a'));
    mac.start();
    await mac.until('the pause', () => mac.state()?.pause?.cause === 'preflight');
    assert.match(mac.state()!.pause!.detail, detail);
    assert.deepEqual(mac.events('start '), []);
    set(mac, false);
    await mac.untilStage(12, 'done');
    assert.equal(mac.state()!.pause, null);
    assert.equal(mac.comments(12).length, 1);
  });
}

test('GitHub being away is recorded and passes', async (t) => {
  const mac = new Mac(t);
  mac.flag('github-down');
  mac.label(12, head('a'));
  mac.start();
  await mac.until('the error', () => Boolean(mac.state()?.lastPollError));
  mac.flag('github-down', false);
  await mac.untilStage(12, 'done');
  assert.equal(mac.state()!.lastPollError, null);
});
