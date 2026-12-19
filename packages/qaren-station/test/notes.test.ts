// Intent: a request that cannot end in a report ends in one note that names the refusal code and
// nothing private, and its label never stays on without a reason.
import assert from 'node:assert/strict';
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

for (const code of ['CANDIDATE_DRIFTED', 'CANDIDATE_UNAVAILABLE', 'OWNERSHIP_UNPROVEN']) {
  test(`a walked run that publish refuses with ${code} ends in one note`, async (t) => {
    const mac = new Mac(t);
    // The CLI answers `failed` for a drifted candidate and `refused` for the other two.
    const result = code === 'CANDIDATE_DRIFTED' ? 'failed' : 'refused';
    mac.change((world) => world.publishRefusals.push({ result, code }));
    mac.label(12, head('a'));
    mac.start();
    await mac.untilStage(12, 'noted');
    await mac.settled();
    assert.equal(mac.events('publish 12').length, 1);
    assert.equal(mac.events('start 12').length, 1);
    assert.equal(mac.comments(12).length, 1);
    assert.match(mac.pr(12).comments[0]!.body, new RegExp(`\`${code}\``));
    assert.equal(mac.pr(12).label, false);
    const attempt = mac.jobs(12)[0]!.attempts[0]!;
    assert.deepEqual([attempt.outcome, attempt.refusal!.code], ['refused', code]);
  });
}

test('a refused report keeps the label for a commit pushed during the run', async (t) => {
  const mac = new Mac(t);
  mac.behave(12, { push: head('b') });
  mac.change((world) =>
    world.publishRefusals.push({ result: 'failed', code: 'CANDIDATE_DRIFTED' }),
  );
  mac.label(12, head('a'));
  mac.start();
  await mac.untilStage(12, 'done');
  const bodies = mac.pr(12).comments.map((comment) => comment.body);
  assert.equal(bodies.length, 2);
  assert.match(bodies[0]!, /`aaaaaaa`[^]*A newer commit was pushed, so `needs-qa` stays/);
  assert.match(bodies[1]!, /^<!-- qaren-run: /);
  assert.equal(mac.jobs(12)[1]!.head, head('b'));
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

test('a run past the station time limit is stopped and counts as an attempt', async (t) => {
  const mac = new Mac(t, { lastResortSeconds: 1.5, stopGraceSeconds: 5 });
  mac.behave(12, { hold: 'build' }, { hold: 'build' });
  mac.label(12, head('a'));
  mac.start();
  await mac.untilStage(12, 'noted');
  assert.equal(mac.events('start 12').length, 2);
  assert.match(mac.pr(12).comments[0]!.body, /`STATION_TIME_LIMIT`/);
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
