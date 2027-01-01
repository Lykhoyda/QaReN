// Intent: on Android, neither Scroll until nor a plain Scroll presses a button of the app's own
// open alert, which a drag over that alert does outside a list.
import '../../helpers/private-tmp.ts';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { captureScreen } from '../../../dist/qa/capture.js';
import { parsePlan } from '../../../dist/qa/plan.js';
import { runPlan, type BlockStore } from '../../../dist/qa/walker.js';
import { scriptedJudge, walker } from './judgment-fixtures.ts';

const { page, alert, after } = JSON.parse(
  readFileSync(
    new URL('../../fixtures/android-app-alert/send-this-draft.json', import.meta.url),
    'utf8',
  ),
);
type Reply = typeof alert;
const long = JSON.parse(
  readFileSync(
    new URL('../../fixtures/android-app-alert/keep-which-copy.json', import.meta.url),
    'utf8',
  ),
).alert;

const SEEN = 'a native alert from the app is in front';
const NEXT = 'Answer the alert in a step before this Scroll, such as a Tap on one of its buttons.';
const MISSING = '1. Scroll down until "The draft will be deleted."';

function read(reply: Reply) {
  return captureScreen({
    appId: 'com.rndevagent.testapp',
    native: async () => ({
      ...structuredClone(reply),
      snapshotVerdict: {
        state: 'ok',
        refMapUpdated: true,
        nodeCount: reply.nodes.length,
        reasons: [],
      },
    }),
    react: async () => ({
      verdict: { state: 'ok', path: 'interactive', complete: true },
      hostEvidence: { hosts: [], complete: true },
      interactive: [],
    }),
  });
}

// The app shows `replies` in turn: only a sent drag or press moves it to the next one.
async function run(line: string, replies: Reply[], store?: BlockStore) {
  let at = 0;
  const fixture = walker(
    [],
    scriptedJudge(() => assert.fail('quoted lines need no model')),
  );
  const move = async (what: string) => {
    fixture.actions.push(what);
    at = Math.min(at + 1, replies.length - 1);
    return { ok: true, proven: true };
  };
  fixture.deps.platform = 'android';
  fixture.deps.presenceUnavailable = true;
  fixture.deps.captureScreen = () => read(replies[at]);
  fixture.deps.scroll = (direction) => move(`scroll ${direction}`);
  fixture.deps.press = () => move('press');
  const result = await runPlan(parsePlan(line).blocks!, fixture.deps, [], store);
  return { result, actions: fixture.actions };
}

// The recorded page as one that has no scroll area. A drag on it leaves no list that could go
// missing, so the navigation check has nothing to say when the alert opens after that drag.
const noList: Reply = {
  ...page,
  nodes: page.nodes.map((node: { type: string }) =>
    node.type === 'android.widget.ScrollView' ? { ...node, type: 'android.view.ViewGroup' } : node,
  ),
};

function assertAlert(result: Awaited<ReturnType<typeof run>>['result']) {
  assert.equal(result.failure?.subreason, 'app-alert-in-front', JSON.stringify(result));
  assert.equal(result.failure.seen, SEEN);
  assert.equal(result.failure.suggestion, NEXT);
}

for (const direction of ['down', 'up']) {
  test(`Scroll ${direction} until sends no drag in front of the app's alert and names it`, async () => {
    const { result, actions } = await run(
      `1. Scroll ${direction} until "The draft will be deleted."`,
      [alert, after],
    );
    assert.deepEqual(actions, [], JSON.stringify(result));
    assertAlert(result);
  });
}

test('a sideways Scroll until names the alert instead of a list it cannot see', async () => {
  const { result, actions } = await run('1. Scroll right until "Chip"', [alert]);
  assert.deepEqual(actions, []);
  assertAlert(result);
});

test('an alert that opens after the first drag gets no second drag', async () => {
  const { result, actions } = await run(MISSING, [noList, alert]);
  assert.deepEqual(actions, ['scroll down'], JSON.stringify(result));
  assertAlert(result);
});

test('words on the alert itself pass without a drag', async () => {
  const { result, actions } = await run('1. Scroll down until "Send this draft?"', [alert, after]);
  assert.equal(result.verdict, 'PASS', JSON.stringify(result));
  assert.deepEqual(actions, []);
});

test('a Tap that answers the alert lets the next Scroll until drag', async () => {
  // The same page before the drag brings the asked words into view.
  const above = {
    ...page,
    nodes: page.nodes.filter((node: { label?: string }) => node.label !== 'Draft answer: none'),
  };
  assert.equal(above.nodes.length, page.nodes.length - 1);
  const { result, actions } = await run(
    '1. Tap "KEEP DRAFT"\n2. Scroll down until "Draft answer: none"',
    [alert, above, page],
  );
  assert.equal(result.verdict, 'PASS', JSON.stringify(result));
  assert.deepEqual(actions, ['press', 'scroll down']);
});

test("a scrollable button area of the app's alert is still scrolled", async () => {
  const { result, actions } = await run('1. Scroll down until "Keep a third copy"', [long]);
  assert.deepEqual(actions, Array(6).fill('scroll down'), JSON.stringify(result));
  assert.match(String(result.failure?.seen), /did not come into view after 6 scrolls/);
});

test('without the alert mark the drag goes out', async () => {
  const { appAlertWindowIndex: _mark, ...unmarked } = alert;
  const { actions } = await run(MISSING, [unmarked, after]);
  assert.equal(actions[0], 'scroll down');
});

test('a truncated read sends no drag and refuses with its own cause', async () => {
  const { result, actions } = await run(MISSING, [{ ...alert, truncated: true }]);
  assert.deepEqual(actions, []);
  assert.match(JSON.stringify(result), /SCREEN_EVIDENCE_INCOMPLETE/);
});

// The recorded alert without some of its views.
const without = (reply: Reply, suffix: string): Reply => ({
  ...reply,
  nodes: reply.nodes.filter((node: { identifier?: string }) => !node.identifier?.endsWith(suffix)),
});

for (const direction of ['down', 'up']) {
  test(`a plain Scroll ${direction} sends no drag over the alert's buttons and names it`, async () => {
    const { result, actions } = await run(`1. Scroll ${direction}`, [alert, after]);
    assert.deepEqual(actions, [], JSON.stringify(result));
    assertAlert(result);
  });
}

// The negative button, at the left, is where the drag lands; the one left over is beside it.
test('a plain Scroll stops although its drag would miss the only button', async () => {
  const { result, actions } = await run('1. Scroll down', [without(alert, 'button2'), after]);
  assert.deepEqual(actions, [], JSON.stringify(result));
  assertAlert(result);
});

// The long alert with some of its areas reporting that they cannot scroll.
const stillAreas = (...ids: string[]): Reply => ({
  ...long,
  nodes: long.nodes.map((node: { index: number }) =>
    ids.includes(String(node.index)) ? { ...node, scrollable: false } : node,
  ),
});
const MESSAGE_AREA = '13';
const BUTTON_AREA = '16';

// A plain Scroll drags the largest area: here the message, which holds no button to press.
test('a plain Scroll over a message that cannot scroll is still sent', async () => {
  const { actions } = await run('1. Scroll down', [stillAreas(MESSAGE_AREA, BUTTON_AREA)]);
  assert.equal(actions[0], 'scroll down');
});

// With only the buttons scrollable, the drag moves to their area.
test("a plain Scroll over a scrollable button area of the app's alert is still sent", async () => {
  const { actions } = await run('1. Scroll down', [stillAreas(MESSAGE_AREA)]);
  assert.equal(actions[0], 'scroll down');
});

// The alert with its title under another testID, as after an app update.
const retitled = (label?: string): Reply => ({
  ...alert,
  nodes: alert.nodes.map((node: { identifier?: string; label?: string }) =>
    node.identifier?.endsWith('alert_title')
      ? { ...node, identifier: 'dialog_heading', ...(label ? { label } : {}) }
      : node,
  ),
});

async function replay(replies: Reply[]) {
  const appRoot = mkdtempSync(join(tmpdir(), 'qaren-alert-scroll-'));
  mkdirSync(join(appRoot, '.qaren'));
  const store = {
    appRoot,
    platform: 'android' as const,
    appId: 'com.rndevagent.testapp',
  };
  const line = '1. Scroll down until "Send this draft?"';
  const file = join(appRoot, '.qaren', 'actions', `${parsePlan(line).blocks![0].slug}.yaml`);
  const saved = await run(line, [alert], store);
  assert.equal(saved.result.verdict, 'PASS', JSON.stringify(saved.result));
  const before = readFileSync(file, 'utf8');
  assert.match(before, /alert_title/);
  const replayed = await run(line, replies, store);
  const now = readFileSync(file, 'utf8');
  rmSync(appRoot, { recursive: true, force: true });
  return { ...replayed, before, now };
}

test('a saved step whose testID is gone is walked again and passes on the words', async () => {
  const { result, actions, now } = await replay([retitled(), after]);
  assert.equal(result.verdict, 'PASS', JSON.stringify(result));
  assert.deepEqual(actions, []);
  assert.match(now, /dialog_heading/);
});

test('a saved step walked again without its words names the alert and keeps its file', async () => {
  const { result, actions, before, now } = await replay([retitled('Send later?'), after]);
  assert.deepEqual(actions, [], JSON.stringify(result));
  assertAlert(result);
  assert.equal(now, before);
});

test('after a sent drag the alert is named, not the stored testID', async () => {
  const { result, actions, before, now } = await replay([noList, retitled('Send later?')]);
  assert.deepEqual(actions, ['scroll down'], JSON.stringify(result));
  assertAlert(result);
  assert.equal(now, before);
});
