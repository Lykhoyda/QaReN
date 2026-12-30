// Intent: a station and its run killed at any moment end in exactly one report or note after a
// restart, with nobody touching the Mac.
import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { head, Mac } from './harness.ts';

const OTHER = '00000000-0000-4000-8000-000000000002';

async function oneReportAfterRestart(mac: Mac): Promise<void> {
  mac.start();
  await mac.untilStage(12, 'done');
  await mac.settled();
  assert.equal(mac.comments(12).length, 1);
  assert.match(mac.comments(12)[0]!, /^<!-- qaren-run: /);
  assert.equal(mac.pr(12).label, false);
  assert.equal(mac.jobs(12).length, 1);
}

test('killed while planning', async (t) => {
  const mac = new Mac(t);
  mac.flag('hold-planning');
  mac.label(12, head('a'));
  mac.start();
  await mac.untilEvent('planning 12');
  assert.equal(mac.jobs(12)[0]!.stage, 'planning');
  await mac.killBoth();
  mac.flag('hold-planning', false);
  await oneReportAfterRestart(mac);
  assert.equal(mac.events('start 12').length, 1);
});

for (const phase of ['build', 'walk'] as const) {
  test(`killed during the ${phase}`, async (t) => {
    const mac = new Mac(t);
    mac.behave(12, { hold: phase });
    mac.label(12, head('a'));
    mac.start();
    await mac.untilEvent(`${phase} 12`);
    await mac.until('the run id on disk', () => Boolean(mac.jobs(12)[0]?.attempts[0]?.runId));
    await mac.killBoth();
    await oneReportAfterRestart(mac);

    const [job] = mac.jobs(12);
    assert.deepEqual(
      job!.attempts.map((attempt) => [attempt.outcome, attempt.cleanup]),
      [
        ['interrupted', 'cleaned'],
        ['walked', 'cleaned'],
      ],
    );
    const recovery = mac.events().filter((line) => /^(xcrun|cleanup|start)/.test(line));
    assert.deepEqual(recovery, [
      `start 12 ${head('a')}`,
      'xcrun simctl shutdown 00000000-0000-4000-8000-000000000001',
      'cleanup check-20261219T000001Z',
      `start 12 ${head('a')}`,
    ]);
  });
}

test('killed, then started with another simulator: the one its run used is shut down', async (t) => {
  const mac = new Mac(t, { device: 'a0000000-0000-4000-8000-000000000001' });
  mac.behave(12, { hold: 'walk' });
  mac.label(12, head('a'));
  mac.start();
  await mac.untilEvent('walk 12');
  await mac.killBoth();
  mac.configure({ device: OTHER });
  await oneReportAfterRestart(mac);
  assert.deepEqual(mac.events('xcrun'), [
    'xcrun simctl shutdown A0000000-0000-4000-8000-000000000001',
  ]);
  assert.match(mac.events('qaren pr').at(-1)!, new RegExp(` --device ${OTHER} `));
});

// What can stand in the place of the cut-off run's own record.
const WRONG_RECORDS: [string, (record: any) => unknown][] = [
  ['is cut short', () => undefined],
  ['is of another run', (record) => ({ ...record, run_id: 'check-20261219T000099Z' })],
  ['has a schema that qaren refuses', (record) => ({ ...record, schema: 'qaren-run/2' })],
  [
    'is of another attempt',
    ({ prepare, ...record }) => ({
      ...record,
      prepare: { ...prepare, command: prepare.command.replace('attempt-1', 'attempt-2') },
    }),
  ],
  [
    'names a simulator that the run was not started for',
    ({ resources, ...record }) => ({
      ...record,
      resources: { ...resources, ios_simulator: { ...resources.ios_simulator, udid: 'all' } },
    }),
  ],
];
for (const [what, wrong] of WRONG_RECORDS) {
  test(`killed, and the record of its run ${what}: nothing is shut down until it is put back`, async (t) => {
    const mac = new Mac(t);
    mac.behave(12, { hold: 'walk' });
    mac.label(12, head('a'));
    mac.start();
    await mac.untilEvent('walk 12');
    await mac.until('the run id on disk', () => Boolean(mac.jobs(12)[0]?.attempts[0]?.runId));
    await mac.killBoth();
    const own = readFileSync(mac.record(1), 'utf8');
    writeFileSync(mac.record(1), JSON.stringify(wrong(JSON.parse(own))) ?? own.slice(0, 40));
    mac.configure({ device: OTHER });
    mac.start();
    await mac.until('the pause', () => mac.state()?.pause?.cause === 'cleanup-unproven');
    await mac.settled();
    assert.deepEqual(mac.events('xcrun'), []);
    assert.match(
      mac.state()!.pause!.detail,
      /run check-20261219T000001Z; its simulator was not shut down: its run\.json is .*; put it back$/,
    );

    writeFileSync(mac.record(1), own);
    await mac.untilStage(12, 'done');
    assert.deepEqual(mac.events('xcrun'), [
      'xcrun simctl shutdown 00000000-0000-4000-8000-000000000001',
    ]);
    assert.equal(mac.state()!.pause, null);
    assert.equal(mac.events('start 12').length, 2);
  });
}

test('killed before the run id was saved, and the record names another run: its cleanup stays owed', async (t) => {
  const mac = new Mac(t);
  mac.behave(12, { hold: 'build' });
  mac.label(12, head('a'));
  mac.start();
  await mac.untilEvent('build 12');
  await mac.killBoth();
  const own = readFileSync(mac.record(1), 'utf8');
  const record = JSON.parse(own);
  record.run_id = 'check-20261219T000099Z';
  writeFileSync(mac.record(1), JSON.stringify(record));
  record.resources.ios_simulator.udid = OTHER;
  record.prepare.command = record.prepare.command.replace('/jobs/12-', '/jobs/13-');
  mkdirSync(dirname(mac.record(99)));
  writeFileSync(mac.record(99), JSON.stringify(record));
  mac.start();
  await mac.until('the pause', () => mac.state()?.pause?.cause === 'cleanup-unproven');
  await mac.settled();
  assert.equal(mac.jobs(12)[0]!.attempts[0]!.runId, 'check-20261219T000001Z');
  assert.deepEqual(mac.events('xcrun'), []);

  writeFileSync(mac.record(1), own);
  await mac.untilStage(12, 'done');
  assert.deepEqual(mac.events('xcrun'), [
    'xcrun simctl shutdown 00000000-0000-4000-8000-000000000001',
  ]);
  assert.deepEqual(mac.events('cleanup check-20261219T000099Z'), []);
});

test('killed before its run had a record, and the plan of another run has a longer name: that run is left alone', async (t) => {
  const mac = new Mac(t);
  mac.behave(12, { hold: 'preflight' });
  mac.label(12, head('a'));
  mac.start();
  await mac.untilEvent('preflight 12');
  await mac.killBoth();
  const other = 'check-20261219T000099Z';
  const plan = join(mac.root, 'state/jobs', mac.jobs(12)[0]!.id, 'attempt-1/plan.md');
  const lease = {
    run_id: other,
    lock_dir: join(mac.root, `locks/device-ios-${OTHER}-0123abcd`),
    holder: `qaren-${other}`,
  };
  mkdirSync(lease.lock_dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(lease.lock_dir, 'holder.json'), JSON.stringify(lease), { mode: 0o600 });
  const record = JSON.parse(readFileSync(new URL('./fixtures/run.json', import.meta.url), 'utf8'));
  record.run_id = other;
  record.phase = 'building';
  record.prepare.command = `qaren check --plan-file ${plan}-copy.md --config app.yaml --device ${OTHER} --json`;
  record.resources = { ios_simulator: { ...record.resources.ios_simulator, udid: OTHER }, lease };
  mkdirSync(dirname(mac.record(99)), { recursive: true });
  writeFileSync(mac.record(99), JSON.stringify(record));
  await oneReportAfterRestart(mac);
  assert.equal(mac.jobs(12)[0]!.attempts[0]!.runId, null);
  assert.deepEqual(mac.events('xcrun'), []);
  assert.deepEqual(mac.events(`cleanup ${other}`), []);
});

// Each still names the cut-off run, and the CLI does not take it for a lease.
const REFUSED_LEASES: [string, 'build' | 'walk', (mac: Mac, holder: string) => void][] = [
  [
    'is a link',
    'build',
    (mac, holder) => {
      renameSync(holder, join(mac.root, 'holder.json'));
      symlinkSync(join(mac.root, 'holder.json'), holder);
    },
  ],
  ['can be written by others', 'build', (_, holder) => chmodSync(holder, 0o666)],
  ['is refused by qaren status', 'walk', (mac) => mac.flag('lease-refused')],
];
for (const [what, phase, spoil] of REFUSED_LEASES) {
  test(`killed during the ${phase}, and its lease ${what}: nothing is shut down`, async (t) => {
    const mac = new Mac(t);
    mac.behave(12, { hold: phase });
    mac.label(12, head('a'));
    mac.start();
    await mac.untilEvent(`${phase} 12`);
    await mac.killBoth();
    const { lock_dir } = JSON.parse(readFileSync(mac.record(1), 'utf8')).resources.lease;
    spoil(mac, join(lock_dir, 'holder.json'));
    mac.flag('stuck-check-20261219T000001Z');
    mac.start();
    await mac.until('the pause', () => mac.state()?.pause?.cause === 'cleanup-unproven');
    await mac.settled();
    assert.deepEqual(mac.events('xcrun'), []);
    assert.match(
      mac.state()!.pause!.detail,
      /was not shut down: the run has no valid lease of it$/,
    );
  });
}

test('killed, and its cleanup keeps failing: only a shutdown that failed is repeated', async (t) => {
  const mac = new Mac(t);
  mac.behave(12, { hold: 'walk' });
  mac.label(12, head('a'));
  mac.start();
  await mac.untilEvent('walk 12');
  await mac.killBoth();
  mac.flag('stuck-check-20261219T000001Z');
  mac.flag('shutdown-fails');
  mac.start();
  await mac.untilEvent('xcrun', 2);
  mac.flag('shutdown-fails', false);
  await mac.until('the shutdown', () => !existsSync(join(mac.root, 'driver')));
  const [shutdowns, cleanups] = [mac.events('xcrun').length, mac.events('cleanup').length];
  await mac.settled();
  await mac.kill();
  mac.start();
  await mac.settled();
  assert.equal(mac.events('xcrun').length, shutdowns);
  assert.ok(mac.events('cleanup').length > cleanups + 5);

  mac.flag('stuck-check-20261219T000001Z', false);
  await mac.untilStage(12, 'done');
  assert.equal(mac.events('xcrun').length, shutdowns);
});

test('killed alone, and its run gave the simulator back before its cleanup failed: that is left alone', async (t) => {
  const mac = new Mac(t);
  mac.behave(12, { hold: 'walk', worktreeStuck: true });
  mac.label(12, head('a'));
  mac.start();
  await mac.untilEvent('walk 12');
  await mac.kill();
  mac.start();
  await mac.until('the pause', () => mac.state()?.pause?.cause === 'cleanup-unproven');
  assert.equal(mac.jobs(12)[0]!.attempts[0]!.refusal!.code, 'RUN_CANCELLED');
  assert.match(
    mac.state()!.pause!.detail,
    /its simulator was not shut down: the run has no valid lease/,
  );
  mac.flag('stuck-check-20261219T000001Z', false);
  await mac.untilStage(12, 'done');
  assert.deepEqual(mac.events('xcrun'), []);
});

test('killed during the build, and another run has the simulator since: it is left alone', async (t) => {
  const mac = new Mac(t);
  mac.behave(12, { hold: 'build' });
  mac.label(12, head('a'));
  mac.start();
  await mac.untilEvent('build 12');
  await mac.killBoth();
  const { lock_dir } = JSON.parse(readFileSync(mac.record(1), 'utf8')).resources.lease;
  const other = { holder: 'qaren-check-20261219T000099Z', run_id: 'check-20261219T000099Z' };
  writeFileSync(join(lock_dir, 'holder.json'), JSON.stringify(other));
  mac.start();
  await mac.untilEvent('busy 12');
  rmSync(lock_dir, { recursive: true });
  await mac.untilStage(12, 'done');
  assert.deepEqual(mac.events('xcrun'), []);
});

test('killed before its run held the simulator, which is left alone', async (t) => {
  const mac = new Mac(t);
  mac.behave(12, { hold: 'preflight' });
  mac.label(12, head('a'));
  mac.start();
  await mac.untilEvent('preflight 12');
  await mac.killBoth();
  await oneReportAfterRestart(mac);
  assert.deepEqual(
    mac.jobs(12)[0]!.attempts.map((attempt) => attempt.outcome),
    ['interrupted', 'walked'],
  );
  assert.deepEqual(mac.events('xcrun'), []);
});

test('killed before the run id was saved', async (t) => {
  const mac = new Mac(t);
  mac.behave(12, { hold: 'build' });
  mac.label(12, head('a'));
  mac.start();
  // Not `start`: the stand-in says that before it writes run.json, which names the run.
  await mac.untilEvent('build 12');
  await mac.killBoth();
  await oneReportAfterRestart(mac);
  assert.equal(mac.jobs(12)[0]!.attempts[0]!.runId, 'check-20261219T000001Z');
});

test('killed alone, while its run ends itself', async (t) => {
  const mac = new Mac(t);
  mac.behave(12, { hold: 'walk' });
  mac.label(12, head('a'));
  mac.start();
  await mac.untilEvent('walk 12');
  await mac.kill();
  await oneReportAfterRestart(mac);
  assert.equal(mac.jobs(12)[0]!.attempts[0]!.refusal!.code, 'RUN_CANCELLED');
  // That run gave the simulator back itself.
  assert.deepEqual(mac.events('xcrun'), []);
});

test('killed before the report was sent', async (t) => {
  const mac = new Mac(t);
  mac.flag('hold-before-comment');
  mac.label(12, head('a'));
  mac.start();
  await mac.untilEvent('publishing 12');
  await mac.killBoth();
  mac.flag('hold-before-comment', false);
  await oneReportAfterRestart(mac);
  assert.equal(mac.events('start 12').length, 1);
});

test('killed while the report is still uploading', async (t) => {
  const mac = new Mac(t);
  // Long enough for the restarted station to reach its own publish while this upload runs.
  mac.change((world) => (world.uploadMs = 3000));
  mac.label(12, head('a'));
  mac.start();
  await mac.untilEvent('gh comment 12 sending');
  await mac.killBoth();
  await oneReportAfterRestart(mac);
  assert.equal(mac.events('gh comment 12 sending').length, 1);
});

test('an upload that outlives the grace pauses the station until it is over', async (t) => {
  const mac = new Mac(t, { stopGraceSeconds: 0.3 });
  mac.change((world) => (world.uploadMs = 3000));
  mac.label(12, head('a'));
  mac.start();
  await mac.untilEvent('gh comment 12 sending');
  await mac.killBoth();
  mac.start();
  await mac.until('the pause', () => mac.state()?.pause?.cause === 'process-still-running');
  await mac.untilStage(12, 'done');
  assert.equal(mac.state()!.pause, null);
  assert.equal(mac.comments(12).length, 1);
});

test('killed right after a note was posted', async (t) => {
  const mac = new Mac(t);
  mac.behave(12, { refuse: { code: 'BUILD_FAILED', phase: 'build' } });
  mac.flag('hold-after-comment-12');
  mac.label(12, head('a'));
  mac.start();
  await mac.untilEvent('gh comment 12 posted');
  await mac.killBoth();
  mac.flag('hold-after-comment-12', false);
  mac.start();
  await mac.untilStage(12, 'noted');
  assert.equal(mac.comments(12).length, 1);
  assert.equal(mac.pr(12).label, false);
});

test('killed twice: the second attempt is the last, and one note says so', async (t) => {
  const mac = new Mac(t);
  mac.behave(12, { hold: 'build' }, { hold: 'walk' });
  mac.label(12, head('a'));
  mac.start();
  await mac.untilEvent('build 12');
  await mac.killBoth();
  mac.start();
  await mac.untilEvent('walk 12');
  await mac.killBoth();
  mac.start();
  await mac.untilStage(12, 'noted');
  await mac.settled();
  assert.equal(mac.events('start 12').length, 2);
  assert.equal(mac.comments(12).length, 1);
  assert.match(mac.pr(12).comments[0]!.body, /`RUN_INTERRUPTED`/);
  assert.equal(mac.pr(12).label, false);
});

test('stopped on purpose: the run ends itself and the stop uses up no attempt', async (t) => {
  const mac = new Mac(t);
  mac.behave(12, { hold: 'walk' }, { hold: 'walk' }, {});
  mac.label(12, head('a'));
  for (const round of [1, 2]) {
    mac.start();
    await mac.untilEvent('walk 12', round);
    await mac.kill('SIGTERM');
    assert.equal(mac.jobs(12)[0]!.stage, 'queued');
  }
  await oneReportAfterRestart(mac);
});

test('a second station on the same state folder is refused', async (t) => {
  const mac = new Mac(t);
  mac.start();
  await mac.until('the first station', () => mac.state()?.lastPollAt != null);
  const second = new Mac(t, { state: `${mac.root}/state` });
  second.start();
  await second.until('the refusal', () => second.output.includes('another station is running'));
});

test('stopped while planning, it starts no run and uses no attempt', async (t) => {
  const mac = new Mac(t);
  mac.flag('hold-planning');
  mac.label(12, head('a'));
  mac.start();
  await mac.untilEvent('planning 12');
  const stopped = mac.kill('SIGTERM');
  await mac.until('the stop', () => mac.output.includes('stopping'));
  mac.flag('release');
  await stopped;
  assert.deepEqual(mac.events('start '), []);
  assert.deepEqual([mac.jobs(12)[0]!.stage, mac.jobs(12)[0]!.attempts.length], ['queued', 0]);
  await oneReportAfterRestart(mac);
});
