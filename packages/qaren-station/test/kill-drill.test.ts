// Intent: a station and its run killed at any moment end in exactly one report or note after a
// restart, with nobody touching the Mac.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { head, Mac } from './harness.ts';

const DEVICE = '00000000-0000-4000-8000-000000000001';
const OTHER = '00000000-0000-4000-8000-000000000002';
const RUN = 'check-20261219T000001Z';
const NOBODY = 'check-20261219T000099Z';

const paused = (mac: Mac) =>
  mac.until('the pause', () => mac.state()?.pause?.cause === 'cleanup-unproven');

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
const PUT_BACK = 'its run.json is missing, damaged or of another run; put it back';
const WRONG_RECORDS: [string, string, (record: any) => unknown][] = [
  ['is cut short', PUT_BACK, () => undefined],
  ['is of another run', PUT_BACK, (record) => ({ ...record, run_id: NOBODY })],
  [
    'names a simulator that the run was not started for',
    'qaren status does not say that the run still holds it',
    ({ resources, ...record }) => ({
      ...record,
      resources: { ...resources, ios_simulator: { ...resources.ios_simulator, udid: 'all' } },
    }),
  ],
];
for (const [what, problem, wrong] of WRONG_RECORDS) {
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
    await paused(mac);
    await mac.settled();
    assert.deepEqual(mac.events('xcrun'), []);
    assert.equal(
      mac.state()!.pause!.detail,
      `qaren cleanup could not finish run ${RUN}; its simulator may still be up: ${problem}`,
    );

    writeFileSync(mac.record(1), own);
    await mac.untilStage(12, 'done');
    assert.deepEqual(mac.events('xcrun'), [`xcrun simctl shutdown ${DEVICE}`]);
    assert.equal(mac.state()!.pause, null);
    assert.equal(mac.events('start 12').length, 2);
  });
}

test('killed before the run id was saved, and the record is wrong: the run is found, and settled once it is put back', async (t) => {
  const mac = new Mac(t);
  mac.behave(12, { hold: 'walk' });
  mac.label(12, head('a'));
  mac.start();
  await mac.untilEvent('walk 12');
  await mac.killBoth();
  // The station may have saved the id before it was killed.
  const path = join(mac.root, 'state/station.json');
  const state = mac.state()!;
  state.jobs[0]!.attempts[0]!.runId = null;
  writeFileSync(path, JSON.stringify(state));
  const own = readFileSync(mac.record(1), 'utf8');
  const record = JSON.parse(own);
  record.run_id = NOBODY;
  record.prepare.command = record.prepare.command.replace(`--device ${DEVICE}`, '--device all');
  record.resources.ios_simulator.udid = 'all';
  writeFileSync(mac.record(1), JSON.stringify(record));
  mac.start();
  await paused(mac);
  await mac.settled();
  assert.equal(mac.jobs(12)[0]!.attempts[0]!.runId, RUN);
  assert.deepEqual(mac.events('xcrun'), []);

  writeFileSync(mac.record(1), own);
  await mac.untilStage(12, 'done');
  assert.deepEqual(mac.events('xcrun'), [`xcrun simctl shutdown ${DEVICE}`]);
  assert.deepEqual(mac.events(`cleanup ${NOBODY}`), []);
});

test('killed before its run had a record, and the plan of another run has a longer name: that run is left alone', async (t) => {
  const mac = new Mac(t);
  mac.behave(12, { hold: 'preflight' });
  mac.label(12, head('a'));
  mac.start();
  await mac.untilEvent('preflight 12');
  await mac.killBoth();
  const plan = join(mac.root, 'state/jobs', mac.jobs(12)[0]!.id, 'attempt-1/plan.md');
  const record = JSON.parse(readFileSync(new URL('./fixtures/run.json', import.meta.url), 'utf8'));
  record.run_id = NOBODY;
  record.phase = 'building';
  record.prepare.command = `qaren check --plan-file ${plan}-copy.md --config app.yaml --json`;
  mkdirSync(dirname(mac.record(99)), { recursive: true });
  writeFileSync(mac.record(99), JSON.stringify(record));
  await oneReportAfterRestart(mac);
  assert.equal(mac.jobs(12)[0]!.attempts[0]!.runId, null);
  assert.deepEqual(mac.events(`cleanup ${NOBODY}`), []);
});

test('killed during the build, and qaren refuses what its lease says: nothing is shut down', async (t) => {
  const mac = new Mac(t);
  mac.behave(12, { hold: 'build' });
  mac.label(12, head('a'));
  mac.start();
  await mac.untilEvent('build 12');
  await mac.killBoth();
  const { lock_dir, holder } = JSON.parse(readFileSync(mac.record(1), 'utf8')).resources.lease;
  writeFileSync(join(lock_dir, 'holder.json'), JSON.stringify({ holder, run_id: RUN }));
  mac.flag(`stuck-${RUN}`);
  mac.start();
  await paused(mac);
  await mac.settled();
  assert.deepEqual(mac.events('xcrun'), []);
  assert.match(mac.state()!.pause!.detail, /may still be up: qaren status does not say/);
});

test('killed during the build, and its simulator refuses to shut down: three tries, then the job goes on', async (t) => {
  const mac = new Mac(t);
  mac.behave(12, { hold: 'build' });
  mac.label(12, head('a'));
  mac.start();
  await mac.untilEvent('build 12');
  await mac.killBoth();
  mac.flag('shutdown-fails');
  mac.start();
  await mac.untilStage(12, 'done');
  const shutdown = `xcrun simctl shutdown ${DEVICE}`;
  assert.deepEqual(
    mac.events().filter((line) => /^(xcrun|cleanup|start)/.test(line)),
    [
      `start 12 ${head('a')}`,
      shutdown,
      shutdown,
      shutdown,
      `cleanup ${RUN}`,
      `start 12 ${head('a')}`,
    ],
  );
  const failed = `try 3 of 3 of simctl shutdown failed: Invalid device: ${DEVICE}`;
  assert.equal(mac.jobs(12)[0]!.attempts[0]!.shutdown!.problem, failed);
  assert.ok(mac.output.includes(`run ${RUN}: ${failed}`));
  assert.equal(mac.state()!.pause, null);
});

test('killed at each try to shut its simulator down: there is no fourth, and the job goes on', async (t) => {
  const mac = new Mac(t);
  mac.behave(12, { hold: 'build' });
  mac.label(12, head('a'));
  mac.start();
  await mac.untilEvent('build 12');
  await mac.killBoth();
  mac.flag('hold-shutdown');
  for (const tries of [1, 2, 3]) {
    mac.start();
    await mac.untilEvent('xcrun', tries);
    await mac.killBoth();
    assert.deepEqual(mac.jobs(12)[0]!.attempts[0]!.shutdown, {
      tries,
      problem: `the station was stopped before try ${tries} of 3 of simctl shutdown answered`,
    });
  }
  mac.start();
  await mac.untilStage(12, 'done');
  assert.equal(mac.events('xcrun').length, 3);
  assert.equal(mac.events(`cleanup ${RUN}`).length, 1);
});

test('killed, and an older station started its run: the pause says that its simulator was not saved', async (t) => {
  const mac = new Mac(t);
  mac.behave(12, { hold: 'walk' });
  mac.label(12, head('a'));
  mac.start();
  await mac.untilEvent('walk 12');
  await mac.killBoth();
  const state = mac.state()!;
  delete state.jobs[0]!.attempts[0]!.device;
  writeFileSync(join(mac.root, 'state/station.json'), JSON.stringify(state));
  mac.start();
  await paused(mac);
  await mac.settled();
  assert.deepEqual(mac.events('xcrun'), []);
  assert.equal(
    mac.state()!.pause!.detail,
    `qaren cleanup could not finish run ${RUN}; its simulator may still be up: ` +
      'an older version of the station started the run and did not save which one it is',
  );

  // Shut down by hand, as the README says.
  rmSync(join(mac.root, 'driver'));
  await mac.untilStage(12, 'done');
  assert.deepEqual(mac.events('xcrun'), []);
});

for (const [what, shutdowns] of [
  ['works', 1],
  ['fails', 3],
] as const) {
  test(`killed, and its cleanup keeps failing: a shutdown that ${what} is called ${shutdowns} time(s)`, async (t) => {
    const mac = new Mac(t);
    mac.behave(12, { hold: 'walk' });
    mac.label(12, head('a'));
    mac.start();
    await mac.untilEvent('walk 12');
    await mac.killBoth();
    mac.flag(`stuck-${RUN}`);
    mac.flag('shutdown-fails', what === 'fails');
    mac.start();
    await mac.untilEvent('xcrun');
    // Not killed: without the answer of the call that it has just made, it would try again.
    await mac.kill('SIGTERM');
    mac.start();
    await mac.untilEvent('cleanup', 5);
    assert.equal(mac.events('xcrun').length, shutdowns);
    assert.equal(
      /try 3 of 3 of simctl shutdown failed/.test(mac.state()!.pause!.detail),
      what === 'fails',
    );

    // By hand, as the pause asks.
    rmSync(join(mac.root, 'driver'), { force: true });
    mac.flag(`stuck-${RUN}`, false);
    await mac.untilStage(12, 'done');
    assert.equal(mac.events('xcrun').length, shutdowns);
  });
}

test('killed alone, and its run gave the simulator back before its cleanup failed: that is left alone', async (t) => {
  const mac = new Mac(t);
  mac.behave(12, { hold: 'walk', worktreeStuck: true });
  mac.label(12, head('a'));
  mac.start();
  await mac.untilEvent('walk 12');
  await mac.kill();
  mac.start();
  await paused(mac);
  assert.equal(mac.jobs(12)[0]!.attempts[0]!.refusal!.code, 'RUN_CANCELLED');
  assert.match(mac.state()!.pause!.detail, /may still be up: qaren status does not say/);
  mac.flag(`stuck-${RUN}`, false);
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
  const other = { holder: `qaren-${NOBODY}`, run_id: NOBODY, at: '2026-12-19T17:28:00Z' };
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
