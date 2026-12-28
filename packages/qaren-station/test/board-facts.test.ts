// Intent: the approved station plan's board follows a running job within five seconds, however
// slow the station's other readings are, keeps a step count the CLI gave when a later read fails,
// and starts no read once the station stops.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { StationFacts } from '../src/board/facts.ts';
import type { Qaren } from '../src/qaren.ts';

const recorded = JSON.parse(
  readFileSync(new URL('./fixtures/watch.json', import.meta.url), 'utf8'),
) as { state: string; steps: { outcome: string }[] };

// The recorded run, live, with its first `passed` steps done and the next one running.
const live = (passed: number) => ({
  ...recorded,
  state: 'live',
  steps: recorded.steps.slice(0, passed + 1).map((step, i) => ({
    ...step,
    outcome: i < passed ? 'pass' : 'running',
  })),
});

type Answer = Awaited<ReturnType<Qaren['watch']>>;

// A helper that never answers holds the simulator and version reads for as long as the test runs.
const held = () => new Promise<never>(() => undefined);

function facts(watch: (runId: string) => Answer, signal = new AbortController().signal) {
  const calls: string[] = [];
  const qaren = {
    watch: async (runId: string) => (calls.push(runId), watch(runId)),
    version: held,
  } as unknown as Qaren;
  return { facts: new StationFacts(qaren, 'device', held, signal), calls };
}

test('a step reaches the board within five seconds while other readings are held', async (t) => {
  const stop = new AbortController();
  t.after(() => stop.abort());
  let passed = 2;
  const history = Array.from({ length: 6 }, (_, i) => ({ runId: `old-${i}`, active: false }));
  // Each history read takes ten seconds; the running job's read answers at once.
  const { facts: board } = facts(
    (runId) =>
      runId === 'now'
        ? { snapshot: live(passed) }
        : (sleep(10_000, undefined, { ref: false }).then(() => ({
            snapshot: recorded,
          })) as unknown as Answer),
    stop.signal,
  );
  const runs = [{ runId: 'now', active: true }, ...history];
  await board.refresh(runs);
  assert.equal(board.steps('now')?.passed, 2);

  passed = 3;
  const changed = Date.now();
  // The page's cadence: one read at a time, a second's pause after each answer.
  while (board.steps('now')?.passed !== 3) {
    await sleep(1000);
    await board.refresh(runs);
    assert.ok(Date.now() - changed < 5000, 'the new step took five seconds or more');
  }
});

test('a failed read keeps the count, and a later one replaces it', async () => {
  let answer: Answer = { snapshot: recorded };
  const { facts: board, calls } = facts(() => answer);
  const runs = [{ runId: 'old', active: false }];
  answer = { snapshot: live(4) };
  await board.refresh(runs);
  assert.equal(board.steps('old')?.passed, 4);
  answer = null;
  await sleep(1100);
  await board.refresh(runs);
  assert.equal(board.steps('old')?.passed, 4, 'an unreadable answer erased the count');
  answer = { snapshot: recorded };
  // After one failure the next read waits twice as long.
  await sleep(2100);
  await board.refresh(runs);
  assert.equal(board.steps('old')?.passed, 8);
  assert.equal(calls.length, 3);
  // A finished run is not read again.
  await sleep(1100);
  await board.refresh(runs);
  assert.equal(calls.length, 3);
});

test('a run the CLI has no record of is read once its job ended', async () => {
  const { facts: board, calls } = facts(() => 'missing');
  const runs = [{ runId: 'gone', active: false }];
  await board.refresh(runs);
  await sleep(1100);
  await board.refresh(runs);
  assert.equal(board.steps('gone'), null);
  assert.equal(calls.length, 1);
});

test('no read starts once the station stops', async () => {
  const stop = new AbortController();
  const { facts: board, calls } = facts(
    () => sleep(300).then(() => ({ snapshot: recorded })) as unknown as Answer,
    stop.signal,
  );
  const runs = Array.from({ length: 4 }, (_, i) => ({ runId: `old-${i}`, active: false }));
  await board.refresh(runs, 0);
  stop.abort();
  await sleep(1000);
  assert.equal(calls.length, 1);
  await board.refresh(runs, 0);
  assert.equal(calls.length, 1);
});
