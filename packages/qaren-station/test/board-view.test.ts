// Intent: the approved station plan's board lists finished-today jobs and the two ways a note can
// end, "noted" and "abandoned"; it links only to the repository's own pages.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { boardOf, type Facts } from '../src/board/view.ts';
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
