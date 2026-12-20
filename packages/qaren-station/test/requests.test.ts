// Intent: the needs-qa label alone turns a pull request into one report, with nobody at the Mac.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { head, Mac } from './harness.ts';

test('a labelled pull request gets one report from the planned command, and loses the label', async (t) => {
  const mac = new Mac(t);
  mac.label(12, head('a'));
  mac.start();
  await mac.untilStage(12, 'done');

  const [job] = mac.jobs(12);
  const plan = join(mac.root, 'state/jobs', job!.id, 'attempt-1/plan.md');
  assert.deepEqual(mac.events('qaren '), [
    `qaren pr 12 --plan-file ${plan} --config ${join(mac.root, 'app.yaml')} --device 00000000-0000-4000-8000-000000000001 --fresh-install --boot-device --json`,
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

test('a commit pushed between the look and the run is the one tested and reported', async (t) => {
  const mac = new Mac(t);
  // The answer that names the first commit is still on its way when the second is pushed.
  mac.change((world) => (world.lookMs = 600));
  mac.label(12, head('a'));
  mac.start();
  await mac.untilEvent('look');
  mac.change(({ pullRequests }) => (pullRequests[0]!.head = head('b')));
  await mac.untilStage(12, 'done');
  await mac.settled();
  assert.match(mac.output, /#12 aaaaaaa: queued/);
  assert.deepEqual(mac.events('start 12'), [`start 12 ${head('b')}`]);
  assert.deepEqual(
    mac.jobs(12).map((job) => job.head),
    [head('b')],
  );
  assert.equal(mac.comments(12).length, 1);
  assert.equal(mac.pr(12).label, false);
});

// A label must be noticed within 30 seconds, however long GitHub takes to answer.
test('a slow answer from GitHub does not delay the next look', async (t) => {
  const mac = new Mac(t, { pollSeconds: 1 });
  mac.change((world) => (world.lookMs = 800));
  mac.start();
  const looks = new Set<string>();
  await mac.until('five looks', () => {
    const at = mac.state()?.lastPollAt;
    return looks.add(at ?? '').size > 5;
  });
  const times = [...looks].filter(Boolean).map((at) => Date.parse(at));
  const apart = (times.at(-1)! - times[0]!) / (times.length - 1);
  assert.ok(apart < 1500, `${apart} ms apart`);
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

test('a commit pushed during the run keeps the label and is tested next', async (t) => {
  const mac = new Mac(t);
  mac.behave(12, { push: head('b') }, {});
  mac.label(12, head('a'));
  mac.start();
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
    mac.behave(12, behavior);
    mac.flag('hold-planning');
    mac.label(12, head('a'));
    mac.start();
    await mac.untilEvent('planning 12');
    // A killed station that comes back is still at the same job.
    await mac.killBoth();
    mac.flag('hold-planning', false);
    mac.label(12, head('a'));
    mac.start();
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
  assert.doesNotMatch(line!, /UNRELATED_TOKEN/);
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
  // A commit pushed now would keep the label of a branch in the repository.
  mac.change((world) => (world.pullRequests[0]!.head = head('b')));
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
    world.pullRequests.push({ ...fork, events, comments: [] });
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
  mac.change((world) => (world.pullRequests[0]!.head = head('b')));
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
