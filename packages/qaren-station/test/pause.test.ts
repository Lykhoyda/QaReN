// Intent: when the Mac cannot run safely the station stops taking work, names the cause, tells each
// waiting request once, and goes on by itself when the cause is gone.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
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

test('a run with unproven ownership is repeated only after cleanup says cleaned', async (t) => {
  const mac = new Mac(t);
  const refusal = { result: 'refused', code: 'OWNERSHIP_UNPROVEN' } as const;
  mac.change((world) => world.publishRefusals.push(refusal));
  // `qaren status` calls this run cleaned all along.
  mac.flag('stuck-check-20261219T000001Z');
  mac.label(12, head('a'));
  mac.start();
  await mac.until('the pause', () => mac.state()?.pause?.cause === 'cleanup-unproven');
  await mac.settled();
  assert.equal(mac.state()!.pause?.runId, 'check-20261219T000001Z');
  assert.equal(mac.events('start 12').length, 1);
  assert.deepEqual(mac.comments(12).map(isPauseNote), [true]);

  mac.flag('stuck-check-20261219T000001Z', false);
  await mac.untilStage(12, 'done');
  assert.equal(mac.events('start 12').length, 2);
  assert.match(mac.comments(12).at(-1)!, /^<!-- qaren-run: /);
});

const signInPause = (mac: Mac) => () => /gh auth status/.test(mac.state()?.pause?.detail ?? '');

for (const [moment, when] of [
  ['before-view', 'before the CLI looked at the pull request'],
  ['before-fetch', 'before the CLI fetched the pull request'],
] as const) {
  test(`a sign-in lost ${when} pauses, keeps the label and uses no attempt`, async (t) => {
    const mac = new Mac(t);
    mac.flag(`lose-sign-in-${moment}`);
    const refuse = { code: 'CORE_SPAWN_FAILED', phase: 'core' };
    // Both attempts are still there afterwards.
    mac.behave(12, { refuse, appStarted: true }, {});
    mac.label(12, head('a'));
    mac.start();
    await mac.until('the pause', signInPause(mac));
    await mac.untilEvent('gh api without sign-in', 5);
    assert.equal(mac.state()!.pause!.cause, 'preflight');
    assert.equal(mac.jobs(12)[0]!.stage, 'queued');
    assert.equal(mac.events('signed out 12').length, 1);
    assert.equal(mac.pr(12).label, true);
    assert.deepEqual(mac.comments(12), []);

    mac.flag('sign-in-lost', false);
    await mac.untilStage(12, 'done');
    assert.equal(mac.events('start 12').length, 2);
    assert.match(mac.comments(12).join(), /^<!-- qaren-run: [^,]*$/);
    assert.equal(mac.state()!.pause, null);
  });
}

// Before the comment, it goes on the last try that a failed publish has.
for (const [moment, posted, failures] of [
  ['before-comment', 0, 3],
  ['after-comment', 1, 0],
] as const) {
  test(`a sign-in lost ${moment.replace('-', ' the ')} of a walked run pauses, then publishes the same run`, async (t) => {
    const mac = new Mac(t);
    mac.flag(`lose-sign-in-${moment}`);
    const failed = { result: 'failed', code: 'PUBLISH_FAILED' } as const;
    mac.change((world) => world.publishRefusals.push(...Array(failures).fill(failed)));
    mac.label(12, head('a'));
    mac.start();
    await mac.until('the pause', signInPause(mac));
    await mac.kill();
    mac.start();
    const seen = mac.events('gh api without sign-in').length;
    await mac.untilEvent('gh api without sign-in', seen + 5);
    assert.equal(mac.state()!.pause!.cause, 'preflight');
    assert.equal(mac.jobs(12)[0]!.stage, 'reporting');
    assert.equal(mac.events('publish 12').length, failures + 1);
    assert.equal(mac.pr(12).label, true);
    assert.equal(mac.comments(12).length, posted);

    mac.flag('sign-in-lost', false);
    await mac.untilStage(12, 'done');
    await mac.settled();
    assert.equal(mac.events('start 12').length, 1);
    assert.equal(mac.events('publish 12').length, failures + 2);
    assert.match(mac.comments(12).join(), /^<!-- qaren-run: [^,]*$/);
    assert.equal(mac.jobs(12)[0]!.verdict, 'PASS');
    assert.equal(mac.pr(12).label, false);
    assert.equal(mac.state()!.pause, null);
  });
}

test('a sign-in that is back at once costs neither an attempt nor a second run', async (t) => {
  const mac = new Mac(t);
  const code = 'GITHUB_AUTH_UNAVAILABLE';
  const late = { refuse: { code: 'CORE_SPAWN_FAILED', phase: 'core' }, appStarted: true };
  mac.behave(12, { refuse: { code, phase: 'pr' } }, late, {});
  mac.change((world) => world.publishRefusals.push({ result: 'refused', code }));
  mac.label(12, head('a'));
  mac.start();
  await mac.untilStage(12, 'done');
  assert.deepEqual(
    mac.jobs(12)[0]!.attempts.map((attempt) => attempt.outcome),
    ['signed-out', 'refused', 'walked'],
  );
  assert.equal(mac.events('publish 12').length, 2);
  assert.equal(mac.comments(12).length, 1);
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
  ['an account that is signed out', /not signed in/, (mac, on) => mac.flag('signed-out', on)],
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

// How long a pause has lasted is on disk, so the test ages it there instead of waiting.
async function pausedSince(mac: Mac, secondsAgo: number): Promise<void> {
  await mac.kill();
  const path = join(mac.root, 'state/station.json');
  const state = JSON.parse(readFileSync(path, 'utf8'));
  state.pause.since = new Date(Date.now() - secondsAgo * 1000).toISOString();
  writeFileSync(path, JSON.stringify(state));
  mac.start();
}

test('a failed check is explained on each waiting request once it has lasted five minutes', async (t) => {
  const mac = new Mac(t);
  mac.flag('doctor-fails');
  mac.label(12, head('a'));
  mac.label(13, head('b'));
  mac.start();
  await mac.until('the pause', () => mac.state()?.pause?.cause === 'preflight');
  await pausedSince(mac, 240);
  await mac.settled();
  assert.deepEqual([mac.comments(12), mac.comments(13)], [[], []]);

  await pausedSince(mac, 301);
  await mac.until('both notes', () => mac.jobs().every((job) => job.pauseNoted));
  await mac.settled();
  for (const number of [12, 13]) {
    assert.deepEqual(mac.comments(number).map(isPauseNote), [true]);
    assert.match(mac.pr(number).comments[0]!.body, /did not pass its own check/);
    assert.equal(mac.pr(number).label, true);
  }
});

test('a pull request that refuses the pause note does not keep the next one from hearing', async (t) => {
  const mac = new Mac(t);
  const refuse = { code: 'BUILD_FAILED', phase: 'build' };
  mac.behave(10, { refuse, cleanupStuck: true });
  mac.flag('comments-refused-20');
  mac.label(10, head('a'), '2026-12-19T10:00:00Z');
  mac.label(20, head('b'), '2026-12-19T10:00:10Z');
  mac.label(30, head('c'), '2026-12-19T10:00:20Z');
  mac.start();
  await mac.until('the note on #30', () => mac.comments(30).length > 0);
  await mac.until('the end of the tries on #20', () => mac.jobs(20)[0]!.pauseNoted);
  assert.equal(mac.jobs(20)[0]!.pauseTries, 4);
  assert.equal(mac.jobs(20)[0]!.stage, 'queued');
});

// launchd starts a service with a PATH that holds no tool installed by hand.
test('a gh that cannot be found is not called signed out', (t) => {
  const mac = new Mac(t);
  rmSync(join(mac.root, 'bin/gh'));
  const check = spawnSync(process.execPath, [MAIN, 'check', '--config', mac.config], {
    env: { PATH: join(mac.root, 'bin'), HOME: mac.root, STATION_TEST_WORLD: mac.root },
    encoding: 'utf8',
    // The answer is there at once, and the command must end with it.
    timeout: 20_000,
  });
  assert.match(check.stdout, /gh did not run; is it on the PATH/);
  assert.equal(check.status, 1);
});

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
