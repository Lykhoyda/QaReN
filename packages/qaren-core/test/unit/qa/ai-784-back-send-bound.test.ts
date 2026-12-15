// An authored Android Back is sent again only after proof the first sent nothing; after a completed or
// possible send, fresh reads decide or the step stays uncertain, and Back-to-launcher keeps its diagnosis.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { recoverAndroidFront } from '../../../dist/qa/android-front.js';
import type { QaDispatchContext } from '../../../dist/domain/qa-dispatch.js';
import { parsePlan } from '../../../dist/qa/plan.js';
import type { Screen } from '../../../dist/qa/screen.js';
import { runPlan } from '../../../dist/qa/walker.js';
import { element, screen, scriptedJudge, walker } from './judgment-fixtures.ts';

const appId = 'dev.qaren.testfixture';
const promptFocus = `mCurrentFocus=Window{f1 u0 com.android.vending/com.google.android.finsky.verifier.impl.PlayProtectDialogsActivity}`;
const appFocus = `mCurrentFocus=Window{a0 u0 ${appId}/${appId}.MainActivity}`;
const HOME_PKG = 'com.google.android.apps.nexuslauncher';

const panel = (): Screen =>
  screen([element('@close', 'Close panel'), element('@note', 'Panel', { kind: 'text' })]);
const home = (): Screen =>
  screen([element('@open', 'Open panel'), element('@done', 'Home screen', { kind: 'text' })]);

type BackReply = 'completed' | 'possible' | 'zero' | 'edge-zero';
type Scenario = {
  // One reply per Back the walker sends, in order; the last repeats.
  replies: BackReply[];
  // Fresh reads after the Back: the screen each read returns; the last repeats.
  afterBack?: (() => Screen)[];
  next?: string;
  frontAfterBack?: Record<string, unknown>;
  // The stand-in prompt covers the app until the one decline.
  prompt?: boolean;
};

async function walk(scenario: Scenario) {
  const f = walker(
    [panel()],
    scriptedJudge(() => ({})),
  );
  f.deps.platform = 'android';
  const counts = { backs: 0, delivered: 0, declines: 0, cuts: [] as string[] };
  const afterBack = scenario.afterBack ?? [panel];
  let reads = 0;
  let sent = false;
  let covered = scenario.prompt === true;
  f.deps.captureScreen = async () =>
    sent ? afterBack[Math.min(reads++, afterBack.length - 1)]() : panel();
  f.deps.back = async (context: QaDispatchContext) => {
    const reply = scenario.replies[Math.min(counts.backs, scenario.replies.length - 1)];
    counts.backs++;
    context.authorize();
    if (reply === 'edge-zero') return context.refuseFrontEdge('none');
    if (reply === 'zero') {
      context.settleSend('none');
      return {
        ok: false,
        proven: false,
        mutation: 'none',
        error: 'QA_BACK_UNSCOPED: nothing was sent',
      };
    }
    sent = true;
    counts.delivered++;
    if (reply === 'possible') {
      context.settleSend('possible');
      return { ok: false, proven: false, mutation: 'possible', error: 'RUNNER_TIMEOUT: no reply' };
    }
    context.settleSend('completed');
    return { ok: true, proven: false };
  };
  if (scenario.frontAfterBack)
    (f.deps as unknown as Record<string, unknown>).frontAfterBack = async () =>
      scenario.frontAfterBack;
  f.deps.failureFront = async () => undefined;
  f.deps.recoverFront = (request) =>
    recoverAndroidFront(
      'back-send-bound',
      appId,
      {
        ...request,
        cut: () => {
          const cut = request.cut();
          counts.cuts.push(String(cut));
          return cut;
        },
      },
      {
        shell: async () => (covered ? promptFocus : appFocus),
        process: async () => true,
        log: () => undefined,
        decline: async () => {
          counts.declines++;
          covered = false;
          return 'closed' as never;
        },
      },
    );
  const plan = `1. Go back${scenario.next ? `\n2. ${scenario.next}` : ''}`;
  const result = await runPlan(parsePlan(plan).blocks!, f.deps);
  return { result, counts, reads: () => reads };
}

const reason = (result: Awaited<ReturnType<typeof walk>>['result']) =>
  JSON.stringify([result.failure, result.refusal, result.steps.map((s) => [s.attempt, s.outcome])]);

test('K1 app-only Back that changes the screen passes with one Back', async () => {
  const { result, counts } = await walk({ replies: ['completed'], afterBack: [home] });
  assert.equal(result.verdict, 'PASS', reason(result));
  assert.equal(counts.backs, 1);
});

test('K2 completed Back on an unchanged screen is never sent again and stays uncertain', async () => {
  const { result, counts, reads } = await walk({
    replies: ['completed'],
    next: 'Wait for "Home screen"',
  });
  assert.notEqual(result.verdict, 'PASS', reason(result));
  assert.equal(counts.backs, 1, reason(result));
  assert.match(reason(result), /ACTION_OUTCOME_UNCERTAIN/);
  assert.ok(reads() >= 3, `fresh read-only reads after the send: ${reads()}`);
});

test('K3 completed Back whose successor shows on the fresh reads passes with one Back', async () => {
  const { result, counts } = await walk({
    replies: ['completed'],
    afterBack: [panel, home],
    next: 'Wait for "Home screen"',
  });
  assert.equal(result.verdict, 'PASS', reason(result));
  assert.equal(counts.backs, 1);
});

test('K4 a possible send on an unchanged screen is never sent again and stays uncertain', async () => {
  const { result, counts } = await walk({ replies: ['possible'], next: 'Wait for "Home screen"' });
  assert.notEqual(result.verdict, 'PASS', reason(result));
  assert.equal(counts.backs, 1, reason(result));
  assert.match(reason(result), /ACTION_OUTCOME_UNCERTAIN/);
});

test('K5 a proven zero-send refusal may send Back once more', async () => {
  const { result, counts } = await walk({ replies: ['zero', 'completed'], afterBack: [home] });
  assert.equal(result.verdict, 'PASS', reason(result));
  assert.equal(counts.backs, 2);
  assert.equal(counts.delivered, 1);
});

test('K6 Back that leaves the app for the launcher keeps back-left-app with one Back', async () => {
  const { result, counts } = await walk({
    replies: ['completed'],
    next: 'Wait for "Home screen"',
    frontAfterBack: { front: 'launcher', homePackage: HOME_PKG, appAlive: true },
  });
  assert.equal(result.verdict, 'FAIL', reason(result));
  assert.equal(result.failure?.subreason, 'back-left-app', reason(result));
  assert.equal(counts.backs, 1);
});

test('K7 a zero-send edge refusal under the prompt declines once and the app gets exactly one Back', async () => {
  const { result, counts } = await walk({
    replies: ['edge-zero', 'completed'],
    afterBack: [home],
    prompt: true,
  });
  assert.equal(result.verdict, 'PASS', reason(result));
  assert.equal(counts.declines, 1);
  assert.deepEqual(counts.cuts, ['restartable']);
  assert.equal(counts.backs, 2);
  assert.equal(counts.delivered, 1);
});
