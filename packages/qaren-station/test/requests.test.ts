// Intent: the needs-qa label alone turns a pull request into one report, with nobody at the Mac.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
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
