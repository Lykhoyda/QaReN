// Intent: on Android, neither Scroll until nor a plain Scroll presses a button of the app's own
// open alert. A drag that starts and ends on one button can press it.
import '../../helpers/private-tmp.ts';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { captureScreen, NativeCaptureError } from '../../../dist/qa/capture.js';
import { parsePlan } from '../../../dist/qa/plan.js';
import type { Judge } from '../../../dist/qa/jev.js';
import { replayBlock, runPlan, walkBlock, type BlockStore } from '../../../dist/qa/walker.js';
import { choice, scriptedJudge, walker } from './judgment-fixtures.ts';

const { page, alert, after } = JSON.parse(
  readFileSync(
    new URL('../../fixtures/android-app-alert/send-this-draft.json', import.meta.url),
    'utf8',
  ),
);
type Reply = typeof alert;
const { alert: long, after: longAfter } = JSON.parse(
  readFileSync(
    new URL('../../fixtures/android-app-alert/keep-which-copy.json', import.meta.url),
    'utf8',
  ),
);

const SEEN = 'a native alert from the app is in front';
const NEXT = 'Answer the alert in a step before this Scroll, such as a Tap on one of its buttons.';
const MISSING = '1. Scroll down until "The draft will be deleted."';

// With `presence`, the reply also carries the complete platform presence a model-read line needs.
function read(reply: Reply, presence = false) {
  const appId = 'com.rndevagent.testapp';
  return captureScreen({
    appId,
    platformPresence: presence,
    native: async (budget) => ({
      ...structuredClone(reply),
      snapshotVerdict: {
        state: 'ok',
        refMapUpdated: true,
        nodeCount: reply.nodes.length,
        reasons: [],
      },
      ...(presence
        ? {
            nodes: reply.nodes.map(
              (node: { index: number; depth: number; label?: string; enabled?: boolean }) => ({
                ...node,
                enabled: node.enabled ?? true,
                presence: {
                  captureId: 'generation-one',
                  generation: 1,
                  nodeIndex: node.index,
                  status: node.depth < 2 ? 'unknown' : 'observed',
                  labelSource: node.label ? 'direct' : 'none',
                  ...(node.depth < 2 ? {} : { observedUptimeMs: 120 }),
                },
              }),
            ),
            snapshotGeneration: 1,
            presenceCapture: {
              version: 2,
              source: 'android-a11y-live',
              enumeration: 'app-windows',
              captureId: 'generation-one',
              appId,
              generation: 1,
              startedUptimeMs: 100,
              endedUptimeMs: 150,
              appliedBudgetMs: budget,
              pointScale: 1,
              complete: true,
            },
          }
        : {}),
    }),
    react: async () => ({
      verdict: { state: 'ok', path: 'interactive', complete: true },
      hostEvidence: { hosts: [], complete: true },
      interactive: [],
    }),
  });
}

const noModel = () => scriptedJudge(() => assert.fail('quoted lines need no model'));
type Area = { x: number; y: number; width: number; height: number };

// The app shows `replies` in turn: only a sent drag or press moves it to the next one. The first
// `refused` drags fail before they are sent, while the app moves on by itself.
async function run(
  line: string,
  replies: Reply[],
  { store, judge = noModel(), refused = 0 }: Options = {},
) {
  let at = 0;
  const fixture = walker([], judge);
  const drags: Area[] = [];
  const advance = () => {
    at = Math.min(at + 1, replies.length - 1);
  };
  const move = async (what: string) => {
    fixture.actions.push(what);
    advance();
    return { ok: true, proven: true };
  };
  fixture.deps.platform = 'android';
  fixture.deps.captureScreen = (input) => read(replies[at], input?.platformPresence === true);
  fixture.deps.scroll = async (direction, context, _distance, within) => {
    if (refused > 0) {
      refused -= 1;
      advance();
      return { ok: false, proven: false, error: 'SCROLL_BAND_TOO_SMALL' };
    }
    context.authorize();
    drags.push(within as Area);
    return move(`scroll ${direction}`);
  };
  fixture.deps.press = () => move('press');
  const result = await runPlan(parsePlan(line).blocks!, fixture.deps, [], store);
  const rows = result.steps.map((row) => row.outcome);
  return { result, actions: fixture.actions, drags, rows };
}
type Options = { store?: BlockStore; judge?: Judge; refused?: number };

// The recorded page as the app's window, with the recorded alert's window in front of it.
function over(base: Reply, front: Reply = alert): Reply {
  const shift = base.nodes.length - 1;
  const window = front.nodes.slice(1).map((node: { index: number; parentIndex: number }) => ({
    ...node,
    ref: `@e${node.index + shift}`,
    index: node.index + shift,
    parentIndex: node.index === 1 ? 0 : node.parentIndex + shift,
  }));
  return { ...front, nodes: [...base.nodes, ...window], appAlertWindowIndex: base.nodes.length };
}

// Where a recorded view lies, and that every drag stayed inside it.
const areaOf = (reply: Reply, index: string): Area =>
  reply.nodes.find((node: { index: number }) => String(node.index) === index).rect;
function assertWithin(drags: Area[], area: Area) {
  for (const drag of drags)
    assert.ok(
      drag.y >= area.y && drag.y + drag.height <= area.y + area.height,
      JSON.stringify({ drag, area }),
    );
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

// An alert with a button list nested in a taller list, and a narrow view beside them that hides two
// words of the inner list. The picture leaves the inner list no room on the plain read, but a full
// drag starts beside the view, so the drag's band is the inner list's.
function besideCover(scrolls: { outer: boolean; inner: boolean }): Reply {
  const [application, window] = alert.nodes;
  const full = { x: 0, y: 0, width: 1080, height: 2340 };
  const node = (parentIndex: number, type: string, rect: Area, more: object = {}) => ({
    type: `android.${type}`,
    rect,
    parentIndex,
    visibleToUser: true,
    hittable: true,
    enabled: true,
    clickable: false,
    scrollable: false,
    label: '',
    identifier: '',
    ...more,
  });
  const word = (label: string, x: number, y: number, painted: boolean) =>
    node(
      4,
      painted ? 'widget.Button' : 'widget.TextView',
      { x, y, width: 160, height: 80 },
      {
        label,
        clickable: painted,
        textPainted: painted,
      },
    );
  const nodes = [
    node(1, 'view.View', { x: 100, y: 1200, width: 200, height: 600 }, { drawingOrder: 2 }),
    node(
      1,
      'widget.ScrollView',
      { x: 100, y: 500, width: 880, height: 1300 },
      {
        scrollable: scrolls.outer,
        drawingOrder: 1,
      },
    ),
    node(3, 'widget.ScrollView', INNER, { scrollable: scrolls.inner }),
    word('First copy', 120, 1250, false),
    word('Second copy', 120, 1450, false),
    word('KEEP DRAFT', 460, 1300, true),
    word('SEND DRAFT', 460, 1650, true),
  ].map((added, at) => ({ ...added, ref: `@e${at + 2}`, index: at + 2 }));
  return { ...alert, nodes: [application, { ...window, rect: full }, ...nodes] };
}
const INNER = { x: 100, y: 1200, width: 880, height: 600 };

test('a view beside the alert does not send the drag over an inner list that cannot scroll', async () => {
  const { result, actions } = await run(MISSING, [besideCover({ outer: true, inner: false })]);
  assert.deepEqual(actions, [], JSON.stringify(result));
  assertAlert(result);
});

test('a view beside the alert still lets a scrollable inner list take the drag', async () => {
  const { result, drags } = await run(MISSING, [besideCover({ outer: false, inner: true })]);
  assert.ok(drags.length > 0, JSON.stringify(result));
  assertWithin(drags, INNER);
  assert.notEqual(result.failure?.subreason, 'app-alert-in-front');
});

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
  const { result, actions, drags } = await run('1. Scroll down until "Keep a third copy"', [long]);
  assert.deepEqual(actions, Array(6).fill('scroll down'), JSON.stringify(result));
  assert.match(String(result.failure?.seen), /did not come into view after 6 scrolls/);
  assertWithin(drags, areaOf(long, BUTTON_AREA));
});

test("one drag in the alert's button area brings its third button into view", async () => {
  const third = longAfter.nodes.find((node: { identifier?: string }) =>
    node.identifier?.endsWith('button3'),
  ).label;
  const { result, actions, drags } = await run(`1. Scroll down until "${third}"`, [
    long,
    longAfter,
  ]);
  assert.equal(result.verdict, 'PASS', JSON.stringify(result));
  assert.deepEqual(actions, ['scroll down']);
  assertWithin(drags, areaOf(long, BUTTON_AREA));
});

// Only the message scrolls: the drag would use the still buttons, so none goes out. Without the
// mark the same step drags those buttons, not the message.
test('a message that scrolls does not let a drag over still buttons through', async () => {
  const line = '1. Scroll down until "Keep a third copy"';
  const stopped = await run(line, [stillAreas(BUTTON_AREA)]);
  assert.deepEqual(stopped.actions, [], JSON.stringify(stopped.result));
  assertAlert(stopped.result);
  const { appAlertWindowIndex: _mark, ...unmarked } = stillAreas(BUTTON_AREA);
  const sent = await run(line, [unmarked]);
  assert.deepEqual(sent.actions, Array(6).fill('scroll down'), JSON.stringify(sent.result));
  assert.match(String(sent.result.failure?.seen), /did not come into view after 6 scrolls/);
  assertWithin(sent.drags, areaOf(long, BUTTON_AREA));
});

// The recorded page as one that scrolls, with a line listed below the screen.
const longPage: Reply = {
  ...page,
  nodes: [
    ...page.nodes.map((node: { type: string }) =>
      node.type === 'android.widget.ScrollView' ? { ...node, scrollable: true } : node,
    ),
    {
      ...page.nodes[52],
      ref: `@e${page.nodes.length}`,
      index: page.nodes.length,
      parentIndex: 24,
      identifier: '',
      label: 'Listed further down',
      rect: { x: 55, y: 2400, width: 970, height: 66 },
      visibleToUser: false,
    },
  ],
};

test('words listed further down the page behind the alert get no drag', async () => {
  const line = '1. Scroll down until "Listed further down"';
  const { appAlertWindowIndex: _mark, ...unmarked } = over(longPage);
  const sent = await run(line, [unmarked]);
  assert.equal(sent.actions[0], 'scroll down', JSON.stringify(sent.result));
  assert.ok(sent.drags[0].height > alert.nodes[1].rect.height, JSON.stringify(sent.drags));
  const { result, actions } = await run(line, [over(longPage)]);
  assert.deepEqual(actions, [], JSON.stringify(result));
  assertAlert(result);
});

// The recorded page with a row of chips that scrolls sideways.
const chipRow: Reply = (() => {
  const index = page.nodes.length;
  const view = (offset: number, parentIndex: number, type: string, rect: Area, more = {}) => ({
    ...page.nodes[27],
    ref: `@e${index + offset}`,
    index: index + offset,
    parentIndex,
    type,
    identifier: `chip-${offset}`,
    label: offset ? `Chip ${offset}` : '',
    rect,
    ...more,
  });
  const row = { x: 0, y: 2000, width: 1080, height: 120 };
  return {
    ...page,
    nodes: [
      ...page.nodes,
      view(0, 24, 'android.widget.HorizontalScrollView', row, {
        scrollable: true,
        clickable: false,
      }),
      view(1, index, 'android.widget.Button', { ...row, x: 20, width: 400 }),
      view(2, index, 'android.widget.Button', { ...row, x: 440, width: 400 }),
    ],
  };
})();

test('a sideways list behind the alert gets no drag', async () => {
  const line = '1. Scroll right until "Chip 9"';
  const open = await run(line, [chipRow]);
  assert.equal(open.actions[0], 'scroll right', JSON.stringify(open.result));
  const { result, actions } = await run(line, [over(chipRow)]);
  assert.deepEqual(actions, [], JSON.stringify(result));
  assertAlert(result);
});

test('an unquoted Scroll until judged absent sends no drag and names the alert', async () => {
  const judge = scriptedJudge((questions) =>
    Object.fromEntries(
      Object.entries(questions).map(([key, question]) => [
        key,
        question.type === 'noul' ? { type: 'noul', noul: 0.01 } : choice(question, 'none'),
      ]),
    ),
  );
  const { result, actions } = await run('1. Scroll down until the delete warning', [alert], {
    judge,
  });
  assert.deepEqual(actions, [], JSON.stringify(result));
  assert.ok(judge.requests.length > 0);
  assertAlert(result);
});

test('a plain Scroll of the page behind the alert still drags the page', async () => {
  const { result, actions, drags } = await run('1. Scroll down', [over(page)]);
  assert.equal(result.verdict, 'PASS', JSON.stringify(result));
  assert.deepEqual(actions, ['scroll down', 'scroll down']);
  assert.ok(drags[0].height > alert.nodes[1].rect.height, JSON.stringify(drags));
});

// The list the step had dragged is gone from the read, which is refused before the alert is looked at.
test('a page list that the alert takes away after a drag refuses as navigated', async () => {
  const { result, actions } = await run(MISSING, [page, alert]);
  assert.deepEqual(actions, ['scroll down']);
  assert.match(JSON.stringify(result), /SCROLL_NAVIGATED/);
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
  const still = stillAreas(MESSAGE_AREA, BUTTON_AREA);
  const { result, actions, drags } = await run('1. Scroll down', [still]);
  assert.equal(result.verdict, 'PASS', JSON.stringify(result));
  assert.deepEqual(actions, ['scroll down', 'scroll down']);
  assertWithin(drags, areaOf(long, MESSAGE_AREA));
});

// With only the buttons scrollable, the drag moves to their area.
test("a plain Scroll over a scrollable button area of the app's alert is still sent", async () => {
  const { result, actions, drags } = await run('1. Scroll down', [stillAreas(MESSAGE_AREA)]);
  assert.equal(result.verdict, 'PASS', JSON.stringify(result));
  assert.deepEqual(actions, ['scroll down', 'scroll down']);
  assertWithin(drags, areaOf(long, BUTTON_AREA));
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

// A store holding what one passing run on `first` saved for `line`.
async function saved(line: string, first: Reply) {
  const appRoot = mkdtempSync(join(tmpdir(), 'qaren-alert-scroll-'));
  mkdirSync(join(appRoot, '.qaren'));
  const store = { appRoot, platform: 'android' as const, appId: 'com.rndevagent.testapp' };
  const file = join(appRoot, '.qaren', 'actions', `${parsePlan(line).blocks![0].slug}.yaml`);
  const { result } = await run(line, [first], { store });
  assert.equal(result.verdict, 'PASS', JSON.stringify(result));
  return { appRoot, store, file };
}

async function replay(
  replies: Reply[],
  {
    // Quotes the testID: a line in other words replays by its words and cannot miss its testID.
    line = '1. Scroll down until "alert_title"',
    first = alert,
    stored = /id: "alert_title"/,
    refused = 0,
  } = {},
) {
  const { appRoot, store, file } = await saved(line, first);
  const before = readFileSync(file, 'utf8');
  assert.match(before, stored);
  const replayed = await run(line, replies, { store, refused });
  const now = readFileSync(file, 'utf8');
  rmSync(appRoot, { recursive: true, force: true });
  return { ...replayed, before, now };
}

test('a saved step whose testID is gone is walked again and passes on the words', async () => {
  const { result, actions, now, rows } = await replay([retitled('alert_title'), after]);
  assert.equal(result.verdict, 'PASS', JSON.stringify(result));
  assert.deepEqual(actions, []);
  assert.deepEqual(rows, ['retry', 'pass']);
  assert.match(now, /id: "dialog_heading"/);
});

test('a saved step walked again without its words names the alert and keeps its file', async () => {
  const { result, actions, before, now, rows } = await replay([retitled(), after]);
  assert.deepEqual(actions, [], JSON.stringify(result));
  assert.deepEqual(rows, ['retry', 'fail']);
  assertAlert(result);
  assert.equal(now, before);
});

test('a step saved by its text is walked again without its words and names the alert', async () => {
  const unnamed: Reply = {
    ...alert,
    nodes: alert.nodes.map((node: { identifier?: string }) =>
      node.identifier?.endsWith('alert_title') ? { ...node, identifier: '' } : node,
    ),
  };
  const { result, actions, before, now, rows } = await replay([retitled('Send later?'), after], {
    line: '1. Scroll down until "Send this draft?"',
    first: unnamed,
    stored: /text: "Send this draft\?"/,
  });
  assert.deepEqual(actions, [], JSON.stringify(result));
  assert.deepEqual(rows, ['retry', 'fail']);
  assertAlert(result);
  assert.equal(now, before);
});

test('a saved step that passes behind the alert is walked again and repaired', async () => {
  const renamed: Reply = {
    ...page,
    nodes: page.nodes.map((node: { identifier?: string }) =>
      node.identifier === 'qa-ea-draft-answer'
        ? { ...node, identifier: 'draft-state', label: 'qa-ea-draft-answer' }
        : node,
    ),
  };
  const { result, actions, now, rows } = await replay([over(renamed), after], {
    line: '1. Scroll down until "qa-ea-draft-answer"',
    first: page,
    stored: /id: "qa-ea-draft-answer"/,
  });
  assert.equal(result.verdict, 'PASS', JSON.stringify(result));
  assert.deepEqual(actions, []);
  assert.deepEqual(rows, ['retry', 'pass']);
  assert.match(now, /id: "draft-state"/);
});

test('after a sent drag the alert is named, not the stored testID', async () => {
  const { result, actions, before, now, rows } = await replay([noList, retitled('Send later?')]);
  assert.deepEqual(actions, ['scroll down'], JSON.stringify(result));
  assert.deepEqual(rows, ['fail']);
  assertAlert(result);
  assert.equal(now, before);
});

test('a drag refused before it was sent still lets the saved step be walked again', async () => {
  const { result, actions, now, rows } = await replay([noList, retitled('alert_title')], {
    refused: 1,
  });
  assert.equal(result.verdict, 'PASS', JSON.stringify(result));
  assert.deepEqual(actions, []);
  assert.deepEqual(rows, ['retry', 'pass']);
  assert.match(now, /id: "dialog_heading"/);
});

// A saved login block acts on stored testIDs in a walk that cannot start over.
test('a saved login whose testID is gone names the alert', async () => {
  const fixture = walker([], noModel());
  fixture.deps.platform = 'android';
  fixture.deps.presenceUnavailable = true;
  fixture.deps.captureScreen = () => read(alert);
  const [block] = parsePlan('1. Scroll down until "login-heading"').blocks!;
  const login = replayBlock(block, {
    steps: [{ until: { id: 'login-heading' } }],
  } as unknown as Parameters<typeof replayBlock>[1]);
  const { failure } = await walkBlock(login, fixture.deps, 0, [], undefined, undefined, {
    login: true,
  });
  assert.equal(failure?.subreason, 'app-alert-in-front', JSON.stringify(failure));
});

// Recovery would dismiss the prompt that follows and could then pass the step on a retry.
test('unresolved words at an alert refuse without a recovery', async () => {
  const fixture = walker([], noModel());
  let reads = 0;
  fixture.deps.platform = 'android';
  fixture.deps.presenceUnavailable = true;
  fixture.deps.hideDevMenu = async () => assert.fail('unexpected overlay action');
  fixture.deps.captureScreen = async () => {
    const screen = await read(alert);
    reads += 1;
    if (reads === 1) return Object.assign(screen, { unresolvedText: ['Offer'] });
    return fixture.actions.length ? screen : Object.assign(screen, { front: 'dialog' as const });
  };
  const result = await runPlan(parsePlan('1. Scroll down until "Offer"').blocks!, fixture.deps);
  assert.deepEqual(
    result.steps.map((row) => [row.line, row.outcome]),
    [[1, 'fail']],
    JSON.stringify(result),
  );
  assert.match(String(result.failure?.seen), /^VISIBILITY_UNSURE/);
  assert.equal(result.failure?.subreason, undefined);
  assert.deepEqual(fixture.actions, []);
});

// A restarted reader starts a step again on a fresh read, where the alert may be gone.
for (const [line, words] of [
  ['1. Scroll right until "Draft answer: none"', 'unresolved'],
  ['1. Scroll down until "Draft answer: none"', 'unresolved'],
  ['1. Scroll down until "Draft answer: none"', 'no screenshot'],
  ['1. Scroll down', 'no screenshot'],
] as const) {
  test(`a relaunched reader gets no retry of ${line.slice(3)} stopped at an alert: ${words}`, async () => {
    const fixture = walker([], noModel());
    let reads = 0;
    let asks = 0;
    fixture.deps.platform = 'android';
    fixture.deps.presenceUnavailable = true;
    fixture.deps.recoverRunner = async () => {
      asks += 1;
      return asks === 1 ? 'relaunched' : 'alive';
    };
    fixture.deps.captureScreen = async () => {
      reads += 1;
      if (reads > 1) return read(page);
      const screen = await read(alert);
      if (words === 'unresolved') Object.assign(screen, { unresolvedText: ['Draft answer: none'] });
      return screen;
    };
    // The reader stops answering while the stopped step takes its picture.
    if (words === 'no screenshot')
      fixture.deps.screenshot = async () => {
        throw new NativeCaptureError();
      };
    const result = await runPlan(parsePlan(line).blocks!, fixture.deps);
    assert.deepEqual(
      result.steps.map((row) => row.outcome),
      ['fail'],
      JSON.stringify(result),
    );
    if (words === 'unresolved') assert.match(String(result.failure?.seen), /^VISIBILITY_UNSURE/);
    assert.equal(asks, 0);
    assert.deepEqual(fixture.actions, []);
  });
}
