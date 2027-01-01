// Intent: a look at GitHub that was asked before a job moved on files nothing and withdraws nothing
// for that pull request, however late its answer arrives. The next look decides.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { enter, reconcile, type Job, type Request } from '../src/domain.ts';
import { GitHub } from '../src/github.ts';
import { Polling } from '../src/requests.ts';
import { head } from './harness.ts';

const at = (minute: number) => `2026-12-19T10:${String(minute).padStart(2, '0')}:00.000Z`;
const [STARTED, ENDED, LATER] = [at(0), at(10), at(20)];

const arrive = (jobs: Job[], look: Request[], asked: string, now = LATER) =>
  reconcile(jobs, look, now, 'poll', Date.parse(asked));
const seen = (jobs: Job[]) => jobs.map((job) => [job.eventId, job.stage]);

const look = (eventId: string): Request[] => [
  { pr: 12, head: head('a'), fork: false, author: 'colleague', eventId, labeledAt: STARTED },
];

function running(jobs: Job[]): Job {
  arrive(jobs, look('LE_1'), STARTED, STARTED);
  enter(jobs[0]!, 'running', STARTED);
  return jobs[0]!;
}

test('a look from during the run that arrives after its end files no second job', () => {
  const jobs: Job[] = [];
  const job = running(jobs);
  // Added again during the run: the station's last read saw the second label, a slow look the first.
  job.eventId = 'LE_2';
  enter(job, 'done', ENDED);
  arrive(jobs, look('LE_1'), at(9));
  assert.deepEqual(seen(jobs), [['LE_2', 'done']]);

  arrive(jobs, look('LE_3'), at(11));
  assert.deepEqual(seen(jobs), [
    ['LE_2', 'done'],
    ['LE_3', 'queued'],
  ]);

  // With the clock set back since, the end lies ahead of the next look, which still decides.
  enter(jobs[1]!, 'done', LATER);
  arrive(jobs, look('LE_4'), at(5), at(6));
  assert.deepEqual(seen(jobs).at(-1), ['LE_4', 'queued']);
});

// Adding a label again takes it off first, and a look can fall between the two.
test('a look without the label from during the run does not withdraw its next attempt', () => {
  const jobs: Job[] = [];
  enter(running(jobs), 'queued', ENDED);
  arrive(jobs, [], at(9));
  assert.deepEqual(seen(jobs), [['LE_1', 'queued']]);

  arrive(jobs, [], at(11));
  assert.deepEqual(seen(jobs), [['LE_1', 'dropped']]);
});

// No attempt used yet, as after a busy simulator: one that the station replaces by a newer label.
test('a look from during the run leaves a queued job alone, whatever it shows', () => {
  const jobs: Job[] = [];
  const job = running(jobs);
  enter(job, 'queued', ENDED);
  arrive(jobs, [{ ...look('LE_2')[0]!, head: head('b'), fork: true }], at(9));
  assert.deepEqual(seen(jobs), [['LE_1', 'queued']]);
  assert.deepEqual([job.moved, job.fork], [false, false]);

  arrive(jobs, look('LE_2'), at(11));
  assert.deepEqual(seen(jobs), [
    ['LE_1', 'dropped'],
    ['LE_2', 'queued'],
  ]);
});

test('a look is dated by when it was asked, not by when its answer came', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  const stop = new AbortController();
  class SlowGitHub extends GitHub {
    override async labelled() {
      t.mock.timers.setTime(800);
      stop.abort();
      return [];
    }
  }
  const asked: number[] = [];
  await new Polling(new SlowGitHub('owner/app', async () => ({})), 1).watch(
    { requests: (_all, _by, askedAt) => asked.push(askedAt), failed: assert.ifError },
    stop.signal,
  );
  assert.deepEqual(asked, [0]);
});
