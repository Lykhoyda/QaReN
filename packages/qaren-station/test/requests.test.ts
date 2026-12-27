// Intent: the needs-qa label alone turns a pull request into one report, with nobody at the Mac.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { GitHub } from '../src/github.ts';
import { Polling } from '../src/requests.ts';
import { head, Mac } from './harness.ts';

test('a labelled pull request gets one report from the planned command, and loses the label', async (t) => {
  const mac = new Mac(t);
  mac.label(12, head('a'));
  mac.start();
  await mac.untilStage(12, 'done');

  const [job] = mac.jobs(12);
  const plan = join(mac.root, 'state/jobs', job!.id, 'attempt-1/plan.md');
  assert.deepEqual(mac.events('qaren '), [
    `qaren pr 12 --commit ${head('a')} --plan-file ${plan} --config ${join(mac.root, 'app.yaml')} --device 00000000-0000-4000-8000-000000000001 --fresh-install --boot-device --json`,
  ]);
  assert.equal(readFileSync(plan, 'utf8'), '# Default plan\n\n- See "Home"\n');
  assert.deepEqual(mac.comments(12), ['<!-- qaren-run: check-20261219T000001Z report=0 -->']);
  assert.equal(mac.pr(12).label, false);
  assert.equal(job!.planSource, 'default');
  assert.equal(job!.verdict, 'PASS');
  assert.equal(job!.reportUrl, mac.pr(12).comments[0]!.url);

  await mac.settled();
  assert.equal(mac.events('start 12').length, 1);
});

test('a plan staged for the pull request is used instead of the default plan', async (t) => {
  const mac = new Mac(t);
  writeFileSync(join(mac.root, 'state/plans/12.md'), '# Checkout\n\n- See "Cart"\n');
  mac.label(12, head('a'));
  mac.start();
  await mac.untilStage(12, 'done');
  const [job] = mac.jobs(12);
  assert.equal(job!.planSource, 'staged');
  const plan = join(mac.root, 'state/jobs', job!.id, 'attempt-1/plan.md');
  assert.equal(readFileSync(plan, 'utf8'), '# Checkout\n\n- See "Cart"\n');
});

test('three requests run one after another in label order', async (t) => {
  const mac = new Mac(t);
  mac.label(30, head('a'), '2026-12-19T10:00:20Z');
  mac.label(10, head('b'), '2026-12-19T10:00:40Z');
  mac.label(20, head('c'), '2026-12-19T10:00:00Z');
  mac.start();
  for (const number of [10, 20, 30]) await mac.untilStage(number, 'done');

  const order = mac.events().filter((line) => /^(start|end|publish) /.test(line));
  assert.deepEqual(
    order.map((line) => line.split(' ').slice(0, 2).join(' ')),
    [
      'start 20',
      'end 20',
      'publish 20',
      'start 30',
      'end 30',
      'publish 30',
      'start 10',
      'end 10',
      'publish 10',
    ],
  );
  for (const number of [10, 20, 30]) assert.equal(mac.comments(number).length, 1);
});

test('a request that arrives while another job runs waits for it and then runs', async (t) => {
  const mac = new Mac(t);
  mac.behave(10, { hold: 'build' });
  mac.label(10, head('a'));
  mac.start();
  await mac.untilEvent('build 10');
  mac.label(20, head('b'));
  await mac.untilStage(20, 'queued');
  await mac.settled();
  assert.deepEqual(mac.events('start '), [`start 10 ${head('a')}`]);

  mac.flag('release');
  await mac.untilStage(20, 'done');
  const order = mac.events().filter((line) => /^(start|publish|end) /.test(line));
  assert.deepEqual(
    order.map((line) => line.split(' ').slice(0, 2).join(' ')),
    ['start 10', 'end 10', 'publish 10', 'start 20', 'end 20', 'publish 20'],
  );
});

// A label must be noticed within 30 seconds, however long GitHub takes to answer.
test('a slow answer from GitHub does not delay the next look', async (t) => {
  // Only the test moves this clock: a real one also counts the time a busy computer takes.
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
  const looks: number[] = [];
  class SlowGitHub extends GitHub {
    override async labelled() {
      looks.push(Date.now());
      await new Promise((resolve) => setTimeout(resolve, 800));
      return [];
    }
  }
  const stop = new AbortController();
  const watching = new Polling(new SlowGitHub('owner/app', async () => ({})), 1).watch(
    { requests() {}, failed: assert.ifError },
    stop.signal,
  );
  while (Date.now() < 4900) {
    t.mock.timers.tick(100);
    await new Promise(setImmediate);
  }
  assert.deepEqual(looks, [0, 1000, 2000, 3000, 4000]);
  stop.abort();
  await watching;
});

test('a state file that cannot be written for a while loses no request', async (t) => {
  const mac = new Mac(t);
  mac.start();
  await mac.settled();
  // The station writes this name first, so a folder there refuses every save like a full disk.
  const blocked = join(mac.root, 'state/station.json.next');
  mkdirSync(blocked);
  mac.label(12, head('a'));
  await mac.until('the refused save', () => mac.output.includes('cannot be written'));
  rmSync(blocked, { recursive: true });
  await mac.untilStage(12, 'done');
  assert.equal(mac.comments(12).length, 1);
});

test('a file that Finder left between the run folders does not stop the station', async (t) => {
  const mac = new Mac(t);
  const stray = join(mac.root, 'home/runs/.DS_Store');
  mkdirSync(join(mac.root, 'home/runs'));
  writeFileSync(stray, '');
  const later = new Date(Date.now() + 3_600_000);
  utimesSync(stray, later, later);
  mac.behave(12, { hold: 'build' });
  mac.label(12, head('a'));
  mac.start();
  await mac.until('the run id', () => Boolean(mac.jobs(12)[0]?.attempts[0]?.runId));
  mac.flag('release');
  await mac.untilStage(12, 'done');
});

// Intent: one label asks for one commit. Code that nobody asked for never runs on the station's Mac.
const NOT_ASKED = /The newest commit came after `needs-qa` was added[^]*Add `needs-qa` again/;

async function onlyTold(mac: Mac): Promise<void> {
  await mac.untilStage(12, 'noted');
  await mac.settled();
  assert.deepEqual(mac.events('start 12'), []);
  assert.equal(mac.jobs(12).length, 1);
  assert.equal(mac.comments(12).length, 1);
  assert.match(mac.pr(12).comments[0]!.body, NOT_ASKED);
  assert.equal(mac.pr(12).label, false);
}

test('a commit pushed while the request waits is not tested until it gets a label', async (t) => {
  const mac = new Mac(t);
  mac.behave(10, { hold: 'build' });
  mac.label(10, head('c'), '2026-12-19T10:00:00Z');
  mac.label(12, head('a'));
  mac.start();
  await mac.untilEvent('build 10');
  await mac.untilStage(12, 'queued');
  mac.push(12, head('b'));
  await mac.settled();
  mac.flag('release');
  await onlyTold(mac);

  mac.label(12, head('b'));
  await mac.untilStage(12, 'done');
  assert.deepEqual(mac.events('start 12'), [`start 12 ${head('b')}`]);
});

test('a commit pushed during a pause is answered at once, not when the pause is over', async (t) => {
  const mac = new Mac(t);
  mac.flag('doctor-fails');
  mac.label(12, head('a'));
  mac.start();
  await mac.until('the pause', () => mac.state()?.pause?.cause === 'preflight');
  mac.push(12, head('b'));
  await onlyTold(mac);
  assert.equal(mac.state()!.pause?.cause, 'preflight');
});

test('a commit pushed after the label while the station was down never runs', async (t) => {
  const mac = new Mac(t);
  mac.label(12, head('a'), '2026-12-19T10:00:00Z');
  mac.push(12, head('b'), '2026-12-19T10:00:01Z');
  mac.start();
  await onlyTold(mac);
});

// GitHub gives whole seconds, so this order is not known.
test('a commit pushed in the same second as the label never runs', async (t) => {
  const mac = new Mac(t);
  mac.label(12, head('a'), '2026-12-19T10:00:00Z');
  mac.push(12, head('b'), '2026-12-19T10:00:00Z');
  mac.start();
  await onlyTold(mac);
});

test('a commit whose push GitHub does not show never runs', async (t) => {
  const mac = new Mac(t);
  mac.label(12, head('a'));
  mac.change(({ pullRequests }) => (pullRequests[0]!.pushes = []));
  mac.start();
  await onlyTold(mac);
});

test('a label added again before the note about the first one is posted still counts', async (t) => {
  const mac = new Mac(t, { publishRetrySeconds: Array(50).fill(0.05) });
  mac.flag('comments-refused-12');
  mac.label(12, head('a'), '2026-12-19T10:00:00Z');
  mac.push(12, head('b'), '2026-12-19T10:00:01Z');
  mac.start();
  await mac.untilEvent('gh comment 12 refused');
  mac.label(12, head('b'));
  mac.flag('comments-refused-12', false);
  await mac.untilStage(12, 'done');
  assert.deepEqual(
    mac.jobs(12).map((job) => job.stage),
    ['noted', 'done'],
  );
  assert.deepEqual(mac.events('start 12'), [`start 12 ${head('b')}`]);
});

test('a commit pushed between the last look and the checkout never runs', async (t) => {
  const mac = new Mac(t);
  mac.behave(12, { hold: 'preflight' });
  mac.label(12, head('a'));
  mac.start();
  await mac.untilEvent('preflight 12');
  mac.push(12, head('b'));
  mac.flag('release');
  await onlyTold(mac);
  assert.equal(mac.events('other commit 12').length, 1);
});

test('a commit pushed between two attempts is not the one the second attempt tests', async (t) => {
  const mac = new Mac(t);
  mac.behave(12, { hold: 'build' });
  mac.label(12, head('a'));
  mac.start();
  await mac.untilEvent('build 12');
  await mac.killBoth();
  mac.push(12, head('b'));
  mac.start();
  await mac.untilStage(12, 'noted');
  await mac.settled();
  assert.deepEqual(mac.events('start 12'), [`start 12 ${head('a')}`]);
  assert.match(mac.pr(12).comments[0]!.body, NOT_ASKED);
  assert.equal(mac.pr(12).label, false);
});

// The state file as an earlier version of the station left it: it took over a commit that was pushed
// while the request waited, and said nothing about it.
test('a job saved while planning is checked again before it runs', async (t) => {
  const mac = new Mac(t);
  mac.flag('hold-planning');
  mac.label(12, head('a'), '2026-12-19T10:00:00Z');
  mac.start();
  await mac.untilEvent('planning 12');
  await mac.killBoth();
  mac.flag('hold-planning', false);
  mac.push(12, head('b'), '2026-12-19T10:00:01Z');
  const state = mac.state()!;
  const { moved: _, ...job } = { ...state.jobs[0]!, head: head('b') };
  const saved = JSON.stringify({ ...state, jobs: [job] });
  writeFileSync(join(mac.root, 'state/station.json'), saved);
  mac.start();
  await onlyTold(mac);
});

test('a commit pushed during the run needs a label of its own', async (t) => {
  const mac = new Mac(t);
  mac.behave(12, { push: head('b') });
  mac.label(12, head('a'));
  mac.start();
  await mac.untilStage(12, 'done');
  await mac.settled();
  assert.deepEqual(mac.events('start 12'), [`start 12 ${head('a')}`]);
  assert.equal(mac.comments(12).length, 1);
  assert.equal(mac.pr(12).label, false);

  mac.label(12, head('b'));
  await mac.untilStage(12, 'done', 2);
  assert.deepEqual(mac.events('start 12'), [`start 12 ${head('a')}`, `start 12 ${head('b')}`]);
});

test('a label that cannot be removed does not count for a later commit', async (t) => {
  const mac = new Mac(t);
  mac.behave(12, { refuse: { code: 'BUILD_FAILED', phase: 'build' } });
  mac.flag('labels-refused-12');
  mac.label(12, head('a'));
  mac.start();
  await mac.untilStage(12, 'abandoned');
  mac.push(12, head('b'));
  await mac.settled();
  assert.equal(mac.pr(12).label, true);
  assert.equal(mac.jobs(12).length, 1);
  assert.equal(mac.comments(12).length, 1);
  assert.equal(mac.events('start 12').length, 1);
});

test('a label put on a commit that was pushed during the run is a request of its own', async (t) => {
  const mac = new Mac(t);
  mac.behave(12, { hold: 'build' });
  mac.label(12, head('a'));
  mac.start();
  await mac.untilEvent('build 12');
  mac.label(12, head('b'));
  mac.flag('release');
  await mac.untilStage(12, 'done', 2);
  assert.deepEqual(mac.events('start 12'), [`start 12 ${head('a')}`, `start 12 ${head('b')}`]);
  assert.equal(mac.comments(12).length, 2);
  assert.equal(mac.pr(12).label, false);
});

test('the label added again on the same commit is a new request', async (t) => {
  const mac = new Mac(t);
  mac.label(12, head('a'));
  mac.start();
  await mac.untilStage(12, 'done');
  mac.label(12, head('a'));
  await mac.untilStage(12, 'done', 2);
  assert.equal(mac.events(`start 12 ${head('a')}`).length, 2);
});

for (const [ending, stage, behavior] of [
  ['report', 'done', {}],
  ['note', 'noted', { refuse: { code: 'BUILD_FAILED', phase: 'build' } }],
] as const) {
  test(`the label added again during the run is answered by its ${ending}`, async (t) => {
    const mac = new Mac(t);
    mac.behave(12, { ...behavior, hold: 'build' });
    mac.label(12, head('a'));
    mac.start();
    await mac.untilEvent('build 12');
    mac.label(12, head('a'));
    mac.flag('release');
    await mac.untilStage(12, stage);
    await mac.settled();
    assert.equal(mac.jobs(12).length, 1);
    assert.equal(mac.events('start 12').length, 1);
    assert.equal(mac.comments(12).length, 1);
    assert.equal(mac.pr(12).label, false);
  });
}

test('the label added again after a note is a new request, also across a restart', async (t) => {
  const mac = new Mac(t);
  mac.behave(12, { refuse: { code: 'BUILD_FAILED', phase: 'build' } });
  mac.flag('hold-after-comment-12');
  mac.label(12, head('a'));
  mac.start();
  await mac.untilEvent('gh comment 12 posted');
  await mac.killBoth();
  mac.flag('hold-after-comment-12', false);
  mac.label(12, head('a'));
  mac.start();
  await mac.untilStage(12, 'done');
  assert.deepEqual(
    mac.jobs(12).map((job) => job.stage),
    ['noted', 'done'],
  );
  assert.equal(mac.events('start 12').length, 2);
});

// Intent: adding the label again asks for another run (README). A posted report has answered its
// request, so a label added after it is not part of it, whatever the station still has to finish.
for (const [when, moment, event] of [
  ['before its label is taken off', 'hold-before-unlabel', 'posted 12'],
  ['after its label was taken off', 'hold-after-unlabel', 'unlabelled 12'],
] as const) {
  test(`the label added again beside a report is a new request, killed ${when}`, async (t) => {
    const mac = new Mac(t);
    mac.flag(moment);
    mac.label(12, head('a'));
    mac.start();
    await mac.untilEvent(event);
    await mac.killBoth();
    mac.flag(moment, false);
    mac.label(12, head('a'));
    // One look shows the report and the new label; the job needs no other answer to end.
    mac.flag('github-lost-after-read');
    mac.start();
    await mac.untilStage(12, 'done');
    assert.equal(mac.jobs(12)[0]!.reportUrl, mac.pr(12).comments[0]!.url);
    mac.flag('github-down', false);
    await mac.untilStage(12, 'done', 2);
    await mac.settled();
    const [first, second] = mac.jobs(12);
    assert.deepEqual([first!.eventId, second!.eventId], ['LE_12_1', 'LE_12_2']);
    assert.deepEqual(
      mac.jobs(12).map((job) => job.reportUrl),
      mac.pr(12).comments.map((comment) => comment.url),
    );
    assert.equal(mac.jobs(12).length, 2);
    assert.equal(mac.events('start 12').length, 2);
    assert.equal(mac.pr(12).label, false);
  });
}

test('a request whose label or pull request goes away while it waits never runs', async (t) => {
  const mac = new Mac(t);
  mac.behave(10, { hold: 'walk' });
  mac.label(10, head('a'), '2026-12-19T10:00:00Z');
  mac.label(20, head('b'), '2026-12-19T10:00:10Z');
  mac.label(30, head('c'), '2026-12-19T10:00:20Z');
  mac.start();
  await mac.untilEvent('walk 10');
  mac.change(({ pullRequests }) => {
    pullRequests.find((pr) => pr.number === 20)!.label = false;
    pullRequests.find((pr) => pr.number === 30)!.open = false;
  });
  await mac.untilStage(20, 'dropped');
  await mac.untilStage(30, 'dropped');
  assert.deepEqual(mac.events('start '), [`start 10 ${head('a')}`]);
});

for (const [what, withdraw] of [
  ['label', { label: false }],
  ['pull request', { open: false }],
] as const) {
  test(`a request whose ${what} goes away after the last poll is dropped without a note`, async (t) => {
    // No second poll comes to notice it.
    const mac = new Mac(t, { pollSeconds: 60 });
    mac.flag('hold-doctor');
    mac.label(12, head('a'));
    mac.start();
    await mac.untilEvent('doctor');
    mac.change(({ pullRequests }) => Object.assign(pullRequests[0]!, withdraw));
    // A newer commit does not turn the withdrawal into an answer.
    mac.push(12, head('b'));
    mac.flag('release');
    await mac.untilStage(12, 'dropped');
    assert.equal(mac.events('look').length, 1);
    assert.deepEqual(mac.events('start 12'), []);
    assert.deepEqual(mac.comments(12), []);
  });
}

test('a newer commit that is labelled after the last poll is tested without a note', async (t) => {
  const mac = new Mac(t, { pollSeconds: 2 });
  mac.flag('hold-doctor');
  mac.label(12, head('a'));
  mac.start();
  await mac.untilEvent('doctor');
  mac.label(12, head('b'));
  mac.flag('release');
  await mac.untilStage(12, 'done');
  assert.deepEqual(mac.events('start 12'), [`start 12 ${head('b')}`]);
  assert.equal(mac.comments(12).length, 1);
});

test('a commit without the sign-in block is still tested and reported', async (t) => {
  const mac = new Mac(t);
  mac.flag('no-sign-in-block');
  mac.label(12, head('a'));
  mac.start();
  await mac.untilStage(12, 'done');
  assert.equal(mac.jobs(12)[0]!.signInBlock, 'missing');
  assert.equal(mac.state()!.pause, null);
  assert.match(mac.comments(12)[0]!, /^<!-- qaren-run: /);
});

// CocoaPods stopped a hand-run baseline with an encoding error where no locale was set.
test('a station without a locale of its own gives its tools a UTF-8 one', async (t) => {
  const mac = new Mac(t);
  mac.label(12, head('a'));
  mac.start();
  await mac.untilStage(12, 'done');
  assert.deepEqual(mac.events('locale '), ['locale en_US.UTF-8']);
});

test('tools started by the station see none of its other environment', async (t) => {
  const mac = new Mac(t);
  mac.label(12, head('a'));
  mac.start();
  await mac.untilStage(12, 'done');
  const [line] = mac.events('environment ');
  assert.match(line!, /QAREN_HOME/);
  assert.doesNotMatch(line!, /QAREN_MACHINE_NAME/);
  assert.doesNotMatch(line!, /UNRELATED_TOKEN/);
});

// Intent: the report says which of the owner's machines ran the check, by the name the station was given.
test('a run is told the machine name of the station', async (t) => {
  const mac = new Mac(t, { machine: 'mac-1' });
  mac.label(12, head('a'));
  mac.start();
  await mac.untilStage(12, 'done');
  assert.deepEqual(mac.events('machine '), ['machine mac-1']);
});

// Intent: only people who may push to the repository can have code run on the station's Mac, and a
// colleague who labels a pull request from a fork learns why it is not tested.
test('a pull request from a fork gets one note and never runs', async (t) => {
  const mac = new Mac(t);
  mac.label(12, head('a'));
  mac.change((world) => {
    world.pullRequests[0]!.fork = true;
    world.uploadMs = 1000;
  });
  mac.start();
  await mac.untilEvent('gh comment 12 sending');
  // Its answer does not depend on the commit, so a newer one changes nothing.
  mac.push(12, head('b'));
  await mac.untilStage(12, 'noted');
  await mac.settled();

  assert.match(mac.pr(12).comments[0]!.body, /does not test pull requests from forks/);
  assert.equal(mac.comments(12).length, 1);
  assert.equal(mac.pr(12).label, false);
  assert.equal(mac.jobs(12).length, 1);
  assert.deepEqual(mac.events('qaren pr'), []);
});

test('a fork is answered during a pause, and the others still wait for its end', async (t) => {
  const mac = new Mac(t);
  mac.flag('doctor-fails');
  mac.label(11, head('a'));
  mac.start();
  await mac.until('the pause', () => mac.state()?.pause?.cause === 'preflight');
  mac.change((world) => {
    const events = [{ id: 'LE_12_1', createdAt: new Date().toISOString() }];
    const fork = { number: 12, head: head('b'), fork: true, open: true, label: true };
    world.pullRequests.push({ ...fork, events, pushes: [], comments: [] });
  });
  await mac.untilStage(12, 'noted');
  assert.equal(mac.jobs(11)[0]!.stage, 'queued');

  mac.flag('doctor-fails', false);
  await mac.untilStage(11, 'done');
  assert.equal(mac.comments(12).length, 1);
  assert.equal(mac.events('start').length, 1);
});

test('a fork that is labelled while a cleanup is still tried never runs', async (t) => {
  const mac = new Mac(t);
  mac.behave(11, { refuse: { code: 'BUILD_FAILED', phase: 'build' }, cleanupStuck: true });
  mac.label(11, head('a'));
  mac.start();
  await mac.untilStage(11, 'noted');
  await mac.until('the pause', () => mac.state()?.pause?.cause === 'cleanup-unproven');
  await mac.kill();

  // After the restart the first look answers while the cleanup still runs.
  mac.label(12, head('b'));
  mac.change((world) => {
    world.pullRequests[1]!.fork = true;
    world.cleanupMs = 1000;
  });
  mac.flag('stuck-check-20261219T000001Z', false);
  mac.start();
  await mac.untilStage(12, 'noted');
  await mac.settled();

  assert.equal(mac.state()!.pause, null);
  assert.equal(mac.comments(12).length, 1);
  assert.deepEqual(mac.events('start 12'), []);
});

test('a fork whose label cannot be removed is not told again for a newer commit', async (t) => {
  const mac = new Mac(t);
  mac.flag('labels-refused-12');
  mac.label(12, head('a'));
  mac.change((world) => (world.pullRequests[0]!.fork = true));
  mac.start();
  await mac.untilStage(12, 'abandoned');
  mac.push(12, head('b'));
  await mac.settled();

  assert.equal(mac.pr(12).label, true);
  assert.equal(mac.comments(12).length, 1);
  assert.equal(mac.jobs(12).length, 1);
});

test('a pull request that GitHub does not clearly place in the repository never runs', async (t) => {
  const mac = new Mac(t);
  mac.label(12, head('a'));
  mac.change((world) => (world.pullRequests[0]!.fork = null));
  mac.start();
  await mac.untilStage(12, 'noted');

  assert.match(mac.pr(12).comments[0]!.body, /does not test pull requests from forks/);
  assert.deepEqual(mac.events('qaren pr'), []);
});
