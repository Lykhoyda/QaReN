// Intent: a request that cannot end in a report ends in one note that names the refusal code and
// nothing private, and its label never stays on without a reason.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { head, Mac } from './harness.ts';

test('a run that ends before the walk gets one note with its code and no other detail', async (t) => {
  const mac = new Mac(t);
  const detail = 'xcodebuild failed in /Users/someone/private-app/ios';
  mac.behave(12, { refuse: { code: 'BUILD_FAILED', phase: 'build', detail } });
  mac.label(12, head('a'));
  mac.start();
  await mac.untilStage(12, 'noted');
  await mac.settled();

  assert.equal(mac.events('start 12').length, 1);
  assert.equal(mac.pr(12).label, false);
  assert.deepEqual(
    mac.pr(12).comments.map((comment) => comment.body),
    [
      [
        `<!-- qaren-station: note pr=12 head=${head('a')} event=LE_12_1 -->`,
        '**QaReN could not report on this pull request.**',
        '',
        'The QA run of commit `aaaaaaa` ended while building the app.',
        '',
        'Refusal code: `BUILD_FAILED`',
        '',
        'Add the `needs-qa` label again to ask for another run.',
        '',
      ].join('\n'),
    ],
  );
});

test('a code that is not code-shaped never reaches the pull request', async (t) => {
  const mac = new Mac(t);
  mac.behave(12, { refuse: { code: '/Users/someone', phase: '/Users/someone' } });
  mac.label(12, head('a'));
  mac.start();
  await mac.untilStage(12, 'noted');
  const body = mac.pr(12).comments[0]!.body;
  assert.match(body, /Refusal code: `UNKNOWN`/);
  assert.doesNotMatch(body, /someone/);
});

// What the CLI answers for a finished run that can never be published.
const spoiled = {
  CANDIDATE_DRIFTED: 'failed',
  CANDIDATE_UNAVAILABLE: 'refused',
  OWNERSHIP_UNPROVEN: 'refused',
  RUN_RECORD_INVALID: 'failed',
  RUN_RECORD_UNAVAILABLE: 'failed',
} as const;
for (const [code, result] of Object.entries(spoiled)) {
  test(`a run that publish turns down with ${code} is repeated once, which can end in the report`, async (t) => {
    const mac = new Mac(t);
    mac.change((world) => world.publishRefusals.push({ result, code }));
    mac.label(12, head('a'));
    mac.start();
    await mac.untilStage(12, 'done');
    await mac.settled();
    assert.equal(mac.events('start 12').length, 2);
    assert.equal(mac.events('publish 12').length, 2);
    assert.match(mac.comments(12).join(), /^<!-- qaren-run: check-20261219T000002Z [^,]*$/);
    assert.equal(mac.pr(12).label, false);
    const attempt = mac.jobs(12)[0]!.attempts[0]!;
    assert.deepEqual([attempt.outcome, attempt.refusal!.code], ['refused', code]);
  });

  test(`a second run that publish turns down with ${code} ends in one note`, async (t) => {
    const mac = new Mac(t);
    mac.change((world) => world.publishRefusals.push({ result, code }, { result, code }));
    mac.label(12, head('a'));
    mac.start();
    await mac.untilStage(12, 'noted');
    await mac.settled();
    assert.equal(mac.events('start 12').length, 2);
    assert.equal(mac.events('publish 12').length, 2);
    assert.equal(mac.comments(12).length, 1);
    assert.match(mac.pr(12).comments[0]!.body, new RegExp(`\`${code}\``));
    assert.equal(mac.pr(12).label, false);
  });
}

test('RUN_RECORD_INVALID after the report was posted brings no second report', async (t) => {
  const mac = new Mac(t);
  const refusal = { result: 'failed', code: 'RUN_RECORD_INVALID', lastRead: true } as const;
  mac.change((world) => world.publishRefusals.push(refusal));
  mac.label(12, head('a'));
  const body = '<!-- qaren-run: check-20261219T000001Z report=0 -->';
  mac.change(({ pullRequests }) =>
    pullRequests[0]!.comments.push({ viewerDidAuthor: true, url: 'report', body }),
  );
  mac.start();
  // One look is enough to keep the report, whatever happens to it or to GitHub afterwards.
  await mac.untilStage(12, 'noting');
  assert.equal(mac.jobs(12)[0]!.reportUrl, 'report');
  mac.flag('github-down', false);
  await mac.untilStage(12, 'done');
  await mac.settled();
  assert.equal(mac.events('start 12').length, 1);
  assert.equal(mac.comments(12).length, 1);
  assert.equal(mac.jobs(12)[0]!.reportUrl, 'report');
  assert.equal(mac.pr(12).label, false);
});

test('a report that cannot be posted ends in a note that takes the label off a newer commit too', async (t) => {
  const mac = new Mac(t);
  mac.behave(12, { push: head('b') });
  const failed = { result: 'failed', code: 'PUBLISH_FAILED' } as const;
  mac.change((world) => world.publishRefusals.push(failed, failed, failed, failed));
  mac.label(12, head('a'));
  mac.start();
  await mac.untilStage(12, 'noted');
  await mac.settled();
  assert.equal(mac.comments(12).length, 1);
  assert.match(mac.pr(12).comments[0]!.body, /`aaaaaaa`[^]*Add the `needs-qa` label again/);
  assert.equal(mac.pr(12).label, false);
  assert.equal(mac.events('start 12').length, 1);
});

// Intent: a posted report ends its request. What GitHub does afterwards cannot reopen or rename it.
for (const label of ['removed', 'absent'] as const) {
  test(`a report whose label is ${label} is done while GitHub cannot be read`, async (t) => {
    const mac = new Mac(t);
    mac.flag('github-lost-after-publish');
    mac.behave(12, { hold: 'build' });
    mac.label(12, head('a'));
    mac.start();
    await mac.untilEvent('build 12');
    if (label === 'absent') mac.change(({ pullRequests }) => (pullRequests[0]!.label = false));
    mac.flag('release');
    await mac.until('the report', () => mac.comments(12).length === 1);
    await mac.untilStage(12, 'done');
    assert.equal(mac.jobs(12)[0]!.reportUrl, mac.pr(12).comments[0]!.url);
    assert.equal(mac.pr(12).label, false);
  });
}

test('a report beside a label that GitHub keeps is done, not given up', async (t) => {
  const mac = new Mac(t);
  mac.flag('labels-refused-12');
  mac.behave(12, { push: head('b') });
  mac.label(12, head('a'));
  mac.start();
  await mac.untilStage(12, 'done');
  await mac.settled();
  assert.equal(mac.jobs(12)[0]!.reportUrl, mac.pr(12).comments[0]!.url);
  assert.equal(mac.comments(12).length, 1);
  assert.equal(mac.events('start 12').length, 1);
});

test('a publish that fails in transport is tried again', async (t) => {
  const mac = new Mac(t);
  const failed = { result: 'failed', code: 'PUBLISH_FAILED' } as const;
  mac.change((world) => world.publishRefusals.push(failed, failed, failed));
  mac.label(12, head('a'));
  mac.start();
  await mac.untilStage(12, 'done');
  assert.equal(mac.events('publish 12').length, 4);
  assert.equal(mac.comments(12).length, 1);
});

test('a publish that keeps failing ends in a note after its last retry', async (t) => {
  const mac = new Mac(t);
  const failed = { result: 'failed', code: 'PUBLISH_FAILED' } as const;
  mac.change((world) => world.publishRefusals.push(failed, failed, failed, failed));
  mac.label(12, head('a'));
  mac.start();
  await mac.untilStage(12, 'noted');
  assert.equal(mac.events('publish 12').length, 4);
  assert.match(mac.pr(12).comments[0]!.body, /ended while posting the report[^]*`PUBLISH_FAILED`/);
});

test('no note is added beside a report that was posted before publish failed', async (t) => {
  const mac = new Mac(t);
  const runId = 'check-20261219T000001Z';
  const failed = { result: 'failed', code: 'PR_UNAVAILABLE' } as const;
  mac.change((world) => world.publishRefusals.push(failed, failed, failed, failed));
  mac.label(12, head('a'));
  // Over a hundred later comments push the report off the first page that is read.
  mac.change(({ pullRequests }) => {
    const { comments } = pullRequests[0]!;
    comments.push({ viewerDidAuthor: true, url: 'report', body: `<!-- qaren-run: ${runId} x -->` });
    for (let i = 0; i < 150; i += 1) {
      comments.push({ viewerDidAuthor: false, url: `${i}`, body: 'chat' });
    }
  });
  mac.start();
  await mac.untilStage(12, 'done');
  assert.equal(mac.comments(12).length, 1);
  assert.equal(mac.jobs(12)[0]!.reportUrl, 'report');
  assert.equal(mac.pr(12).label, false);
});

test('a comment someone else wrote does not pass for the note', async (t) => {
  const mac = new Mac(t);
  mac.behave(12, { refuse: { code: 'BUILD_FAILED', phase: 'build' } });
  mac.label(12, head('a'));
  const body = `<!-- qaren-station: note pr=12 head=${head('a')} event=LE_12_1 -->`;
  mac.change(({ pullRequests }) =>
    pullRequests[0]!.comments.push({ viewerDidAuthor: false, url: 'copy', body }),
  );
  mac.start();
  await mac.untilStage(12, 'noted');
  assert.equal(mac.comments(12).length, 1);
});

test('a pull request that refuses comments does not hold up the next request', async (t) => {
  const mac = new Mac(t);
  mac.flag('comments-refused-10');
  mac.behave(10, { refuse: { code: 'BUILD_FAILED', phase: 'build' } });
  mac.label(10, head('a'), '2026-12-19T10:00:00Z');
  mac.start();
  await mac.untilStage(10, 'abandoned');
  mac.label(20, head('b'));
  await mac.untilStage(20, 'done');
});

test('a run past the station time limit before the app started ends in one note at once', async (t) => {
  const mac = new Mac(t, { lastResortSeconds: 1.5, stopGraceSeconds: 5 });
  mac.behave(12, { hold: 'build' });
  mac.label(12, head('a'));
  mac.start();
  await mac.untilStage(12, 'noted');
  await mac.settled();
  assert.equal(mac.events('build 12').length, 1);
  assert.equal(mac.events('start 12').length, 1);
  assert.equal(mac.comments(12).length, 1);
  assert.match(mac.pr(12).comments[0]!.body, /`STATION_TIME_LIMIT`/);
  assert.equal(mac.pr(12).label, false);
});

const lateFailure = { refuse: { code: 'CORE_SPAWN_FAILED', phase: 'core' }, appStarted: true };

test('a failure after the app started gets a second attempt, which can end in the report', async (t) => {
  const mac = new Mac(t);
  mac.behave(12, lateFailure, {});
  mac.label(12, head('a'));
  mac.start();
  await mac.untilStage(12, 'done');
  await mac.settled();
  assert.equal(mac.events('start 12').length, 2);
  assert.equal(mac.comments(12).length, 1);
  assert.match(mac.pr(12).comments[0]!.body, /qaren-run/);
});

test('a second failure after the app started ends in one note', async (t) => {
  const mac = new Mac(t);
  mac.behave(12, lateFailure, lateFailure);
  mac.label(12, head('a'));
  mac.start();
  await mac.untilStage(12, 'noted');
  await mac.settled();
  assert.equal(mac.events('start 12').length, 2);
  assert.equal(mac.comments(12).length, 1);
  assert.match(mac.pr(12).comments[0]!.body, /`CORE_SPAWN_FAILED`/);
  assert.equal(mac.pr(12).label, false);
});

test('a run whose own record is lost counts as started when the station saw it start', async (t) => {
  const mac = new Mac(t);
  const runJson = join(mac.root, 'home/runs/check-20261219T000001Z/run.json');
  mac.behave(12, { ...lateFailure, appStarted: false, hold: 'build', damaged: true }, {});
  mac.label(12, head('a'));
  mac.start();
  // The app starts minutes after the run got its id.
  await mac.until('the run id', () => Boolean(mac.jobs(12)[0]?.attempts[0]?.runId));
  const record = JSON.parse(readFileSync(runJson, 'utf8'));
  record.history = [{ at: '2026-12-19T17:29:11Z', phase: 'walking', note: 'walking' }];
  writeFileSync(runJson, JSON.stringify(record));
  await mac.until('the start', () => mac.jobs(12)[0]?.attempts[0]?.appStarted === true);
  mac.flag('release');
  await mac.until('the pause', () => mac.state()?.pause?.cause === 'cleanup-unproven');
  await mac.settled();
  assert.throws(() => JSON.parse(readFileSync(runJson, 'utf8')));
  assert.equal(mac.jobs(12)[0]!.stage, 'queued');
  assert.equal(mac.events('start 12').length, 1);

  writeFileSync(runJson, JSON.stringify({ ...record, phase: 'cleaned' }));
  await mac.untilStage(12, 'done');
  assert.equal(mac.events('start 12').length, 2);
  assert.match(mac.comments(12).at(-1)!, /^<!-- qaren-run: /);
});

test('a run whose own record is lost ends in one note when nothing shows that the app started', async (t) => {
  const mac = new Mac(t);
  mac.behave(12, { refuse: { code: 'BUILD_FAILED', phase: 'build' }, damaged: true });
  mac.label(12, head('a'));
  mac.start();
  await mac.untilStage(12, 'noted');
  await mac.settled();
  assert.equal(mac.state()!.pause!.cause, 'cleanup-unproven');
  assert.equal(mac.events('start 12').length, 1);
  assert.equal(mac.comments(12).length, 1);
  assert.match(mac.pr(12).comments[0]!.body, /`BUILD_FAILED`/);
});

test('a plan that fails on the app is reported and not repeated', async (t) => {
  const mac = new Mac(t);
  mac.behave(12, { verdict: 'FAIL' });
  mac.label(12, head('a'));
  mac.start();
  await mac.untilStage(12, 'done');
  await mac.settled();
  assert.equal(mac.jobs(12)[0]!.verdict, 'FAIL');
  assert.equal(mac.events('start 12').length, 1);
  assert.equal(mac.comments(12).length, 1);
  assert.match(mac.pr(12).comments[0]!.body, /qaren-run/);
});

test('a run whose result was saved before the station time limit is reported, not repeated', async (t) => {
  const mac = new Mac(t, { lastResortSeconds: 3, stopGraceSeconds: 5 });
  mac.behave(12, { hold: 'saved' });
  mac.label(12, head('a'));
  mac.start();
  await mac.untilStage(12, 'done');
  await mac.settled();
  assert.equal(mac.events('saved 12').length, 1);
  assert.equal(mac.jobs(12)[0]!.attempts[0]!.refusal!.code, 'STATION_TIME_LIMIT');
  assert.equal(mac.events('start 12').length, 1);
  assert.equal(mac.events('publish 12').length, 1);
  assert.equal(mac.comments(12).length, 1);
  assert.match(mac.pr(12).comments[0]!.body, /qaren-run/);
  assert.equal(mac.pr(12).label, false);
});

test('a run stopped after its walk but before its result was final is repeated, then noted', async (t) => {
  const mac = new Mac(t, { lastResortSeconds: 1.5, stopGraceSeconds: 5 });
  mac.behave(12, { hold: 'finalize' }, { hold: 'finalize' });
  mac.label(12, head('a'));
  mac.start();
  await mac.untilStage(12, 'noted');
  await mac.settled();
  assert.equal(mac.events('finalize 12').length, 2);
  assert.equal(mac.events('start 12').length, 2);
  assert.deepEqual(mac.events('publish 12'), []);
  assert.equal(mac.comments(12).length, 1);
  assert.match(mac.pr(12).comments[0]!.body, /`STATION_TIME_LIMIT`/);
  assert.equal(mac.pr(12).label, false);
});

test('a publish past the station time limit is tried once more, then ends in one note', async (t) => {
  const mac = new Mac(t, { lastResortSeconds: 3, stopGraceSeconds: 5 });
  mac.flag('hold-before-comment');
  mac.label(12, head('a'));
  mac.start();
  await mac.untilStage(12, 'noted');
  assert.equal(mac.events('publishing 12').length, 2);
  assert.equal(mac.events('start 12').length, 1);
  assert.equal(mac.comments(12).length, 1);
  assert.match(
    mac.pr(12).comments[0]!.body,
    /ended while posting the report[^]*`STATION_TIME_LIMIT`/,
  );
});

test('a killed station does not forget that a publish ran into the time limit', async (t) => {
  const mac = new Mac(t, { lastResortSeconds: 3, stopGraceSeconds: 5, publishRetrySeconds: [60] });
  mac.flag('hold-before-comment');
  mac.label(12, head('a'));
  mac.start();
  await mac.until('the first limit', () => mac.jobs(12)[0]?.attempts[0]?.publishTimeouts === 1);
  await mac.kill();
  mac.start();
  await mac.untilStage(12, 'noted');
  assert.equal(mac.events('publishing 12').length, 2);
});
