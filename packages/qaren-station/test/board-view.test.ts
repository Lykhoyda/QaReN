// Intent: the approved station plan's board lists finished-today jobs, each ending as what
// happened: the published verdict, PASS, FAIL or REFUSED, a note, or GitHub refusing the station;
// a link is drawn only when it is an address on github.com.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { boardOf, countSteps, type Facts } from '../src/board/view.ts';
import type { Job } from '../src/domain.ts';
import type { State } from '../src/store.ts';

const facts: Facts = { steps: () => null, simulator: () => 'booted', qaren: () => null };

const job = (pr: number, stage: Job['stage'], stageSince: string, extra: Partial<Job> = {}) =>
  ({
    id: `${pr}`,
    pr,
    author: 'colleague',
    fork: false,
    head: 'a'.repeat(40),
    moved: false,
    eventId: `LE_${pr}`,
    labeledAt: '2026-12-20T08:00:00.000Z',
    noticedBy: 'poll',
    stage,
    stageSince,
    planSource: 'default',
    signInBlock: 'present',
    attempts: [],
    busyPolls: 0,
    refusal: null,
    noteTries: 0,
    verdict: null,
    reportUrl: null,
    noteUrl: null,
    pauseNoted: null,
    pauseTries: 0,
    pauseOwed: null,
    ...extra,
  }) as Job;

const state = (jobs: Job[]): State => ({
  schema: 'qaren-station/1',
  repository: 'owner/app',
  lastPollAt: '2026-12-20T09:00:00.000Z',
  lastPollError: null,
  webhook: null,
  pause: null,
  jobs,
});

test('only today is finished, and each ending reads as what happened', () => {
  const dayStart = Date.parse('2026-12-20T00:00:00.000Z');
  const board = boardOf(
    state([
      job(1, 'done', '2026-12-19T23:59:00.000Z', { verdict: 'PASS' }),
      job(2, 'abandoned', '2026-12-20T08:10:00.000Z'),
      job(3, 'dropped', '2026-12-20T08:20:00.000Z'),
      job(4, 'done', '2026-12-20T08:30:00.000Z', {
        verdict: 'FAIL',
        reportUrl: 'javascript:alert(1)',
      }),
    ]),
    facts,
    Date.parse('2026-12-20T09:00:00.000Z'),
    dayStart,
  );
  assert.deepEqual(
    board.lanes.finished.map((row) => [row.pr, row.outcome, row.link]),
    [
      [4, 'FAIL', null],
      [3, 'withdrawn', null],
      [2, 'abandoned', null],
    ],
  );
});

test('a published REFUSED, a report without its verdict and a note GitHub kept read apart', () => {
  const report = 'https://github.com/owner/app/pull/5#issuecomment-1';
  const note = 'https://github.com/owner/app/pull/7#issuecomment-2';
  const board = boardOf(
    state([
      job(5, 'done', '2026-12-20T08:10:00.000Z', { verdict: 'REFUSED', reportUrl: report }),
      job(6, 'done', '2026-12-20T08:20:00.000Z', { reportUrl: report }),
      job(7, 'abandoned', '2026-12-20T08:30:00.000Z', { noteUrl: note }),
      job(8, 'abandoned', '2026-12-20T08:40:00.000Z', { reportUrl: report, noteUrl: note }),
    ]),
    facts,
    Date.parse('2026-12-20T09:00:00.000Z'),
    Date.parse('2026-12-20T00:00:00.000Z'),
  );
  assert.deepEqual(
    board.lanes.finished.map((row) => [row.pr, row.outcome, row.link, row.reported]),
    [
      [8, 'abandoned', report, true],
      [7, 'abandoned', note, false],
      [6, 'reported', report, true],
      [5, 'REFUSED', report, true],
    ],
  );
});

// Intent: a run waiting for memory or a build slot shows that wait, not the stage it waits inside.
test('a wait for memory or a build slot is the stage shown', () => {
  const stages = (wait: string) => [
    { name: 'build_decision', state: 'running', ms: null },
    { name: wait, state: 'running', ms: null },
  ];
  for (const wait of ['host_wait', 'build_lock_wait']) {
    assert.equal(countSteps({ steps: [], stages: stages(wait) })?.stage, wait);
  }
});

// Intent: the board's step count matches the CLI's own, which counts every step but a declaration,
// so a retried or cut-off step neither vanishes nor counts as passed or failed.
test('the step total counts retried and unfinished steps, and no declaration', () => {
  const watched = JSON.parse(
    readFileSync(new URL('./fixtures/watch.json', import.meta.url), 'utf8'),
  ) as { steps: { outcome: string }[]; stages: unknown[] };
  watched.steps[5]!.outcome = 'retry';
  watched.steps[6]!.outcome = 'unfinished';
  watched.steps[7]!.outcome = 'declared';
  assert.deepEqual(countSteps(watched), {
    total: 7,
    passed: 5,
    failed: 0,
    running: 0,
    stage: null,
  });
});

// Intent: the approved board shows each job's author handle, including a GitHub managed account's
// login such as `mona-cat_octo`, and nothing that is not a login.
test('a managed login is shown as its handle, and free text is not', () => {
  const authors = ['mona-cat_octo', 'dependabot[bot]', 'Drop table; see <b>', 'a'.repeat(40)];
  const board = boardOf(
    state(authors.map((author, i) => job(i + 1, 'queued', '2026-12-20T08:00:00.000Z', { author }))),
    facts,
    Date.parse('2026-12-20T09:00:00.000Z'),
    Date.parse('2026-12-20T00:00:00.000Z'),
  );
  assert.deepEqual(
    board.lanes.waiting.map((row) => row.author),
    ['mona-cat_octo', 'dependabot[bot]', null, null],
  );
});

// Intent: QA of the board found a job's time jumping back from Planning to Running; the elapsed
// time counts from when work on the job began, through planning and running alike.
test('a job counts its time from entering planning, and running keeps that count', () => {
  const dayStart = Date.parse('2026-12-20T00:00:00.000Z');
  const planningAt = '2026-12-20T08:40:00.000Z';
  const planning = job(5, 'planning', planningAt);
  const running = job(5, 'running', '2026-12-20T08:40:02.000Z', {
    attempts: [{ number: 1, startedAt: planningAt, runId: null } as Job['attempts'][number]],
  });
  const since = (one: Job) =>
    boardOf(state([one]), facts, Date.parse('2026-12-20T09:00:00.000Z'), dayStart).lanes;
  assert.equal(since(planning).planning[0]?.since, planningAt);
  assert.equal(since(running).running[0]?.since, planningAt);
});
