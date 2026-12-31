import '../../helpers/private-tmp.ts';
import { test } from 'node:test';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join as joinPath } from 'node:path';
import assert from 'node:assert/strict';
import { parsePlan, planDiagnostics, planJevLines } from '../../../dist/qa/plan.js';
import type { Block } from '../../../dist/qa/plan.js';
import { join, markDrawnWords, validateReactHostEvidence } from '../../../dist/qa/screen.js';
import type { Element, NativeNode, ReactHostEvidence, Screen } from '../../../dist/qa/screen.js';
import type { HostTypography } from '../../../dist/qa/host-typography.js';
import type { Ledger, LedgerRow } from '../../../dist/qa/ledger.js';
import { NativeSnapshotIncomplete } from '../../../dist/qa/private-input.js';
import { CaptureDeadline } from '../../../dist/qa/capture.js';
import { absenceEvidence } from '../../../dist/qa/evidence.js';
import { navigationOnly } from '../../../dist/qa/interaction-policy.js';
import { recoveredPressProven } from '../../../dist/qa/press-retry.js';
import { loadBlock, readBlock, serializeBlock, storedMatches } from '../../../dist/qa/blocks.js';
import {
  ABSENCE_SETTLE_MS,
  WAIT_BUDGET_MS,
  absenceAnchor,
  loginBlock,
  replayBlock,
  runPlan,
  walkBlock,
  type WalkerDeps,
} from '../../../dist/qa/walker.js';
import { element, scriptedJudge, walker } from './judgment-fixtures.ts';
import { untitledReading } from '../../helpers/untitled-alerts.ts';
import { replayCapture } from './ios-capture-replay.ts';

function blocks(markdown: string): Block[] {
  const parsed = parsePlan(markdown);
  assert.ok(parsed.blocks, JSON.stringify(parsed.refused));
  return parsed.blocks;
}

// A complete React read with per-host text and no view hidden from accessibility.
const typography = (nodes: HostTypography['nodes'] = [], complete = true): HostTypography => ({
  version: 1,
  complete,
  durationMs: 1,
  coordinateSpace: 'window-points',
  nodes,
});
const reactRead = (
  hosts: ReactHostEvidence['hosts'] = [],
  text = typography(),
): ReactHostEvidence => ({ hosts, complete: true, typography: text });

const view = (elements: Element[], extra: Partial<Screen> = {}): Screen => ({
  front: 'app',
  elements,
  visibleText: elements.filter((e) => !e.offscreen).map((e) => e.label ?? ''),
  coverage: { native: 'complete', react: 'complete' },
  reactHostEvidence: reactRead(),
  ...extra,
});

const text = (ref: string, label: string, extra: Partial<Element> = {}): Element =>
  element(ref, label, {
    kind: 'text',
    visibilityEvidence: 'visible',
    ...extra,
  });
const welcome = text('@welcome', 'Welcome', { testID: 'home-welcome' });
const promo = text('@promo', 'Try premium', { testID: 'home-promo' });
const closePromo = element('@close', 'Close promo', {
  testID: 'home-promo-close',
});
const home = view([welcome]);
const homeWithPromo = view([welcome, promo, closePromo]);

// The screen is a function of the clock and of what was pressed when; only reads and sleep advance time.
function app(render: (t: number, pressed: Map<string, number>) => Screen, readMs = 100) {
  const actions: string[] = [];
  const pressed = new Map<string, number>();
  let time = 0;
  const deps: WalkerDeps = {
    judge: scriptedJudge(() => assert.fail('an absence check never asks Jev')),
    async captureScreen() {
      time += readMs;
      return render(time, pressed);
    },
    async press(ref) {
      actions.push(`press ${ref}`);
      if (!pressed.has(ref)) pressed.set(ref, time);
      return { ok: true, proven: false };
    },
    async fill() {
      return { ok: true, proven: true };
    },
    async scroll() {
      return { ok: true, proven: false };
    },
    async back() {
      return { ok: true, proven: false };
    },
    async dialog(action) {
      actions.push(`dialog ${action}`);
      return { ok: true, proven: true };
    },
    async hideDevMenu() {
      actions.push('hide dev menu');
      return { ok: true, proven: true };
    },
    async screenshot(name) {
      return name;
    },
    now: () => time,
    async sleep(ms) {
      time += ms;
    },
    row: () => {},
  };
  return { deps, actions, clock: () => time };
}

const ledgerOf = async (markdown: string, deps: WalkerDeps): Promise<Ledger> =>
  (await runPlan(blocks(markdown), deps)) as Ledger;
const rowOf = (ledger: Ledger, line: number): LedgerRow | undefined =>
  ledger.steps.filter((row) => row.line === line).at(-1);
const seenOf = (ledger: Ledger): string => JSON.stringify(ledger.failure?.seen);

const PLAN = '1. Wait for "home-welcome"\n✓ "Try premium" is not on screen\n';

test('the parser reads an absence check as a literal check that needs no model', () => {
  for (const line of [
    '✓ "Try premium" is not on screen',
    '✓ "Try premium" is NOT on the screen',
    '✔ “Try premium” is not visible',
    '- ✓ "Try premium" is not on screen',
  ]) {
    const [block] = blocks(`1. Wait for "Welcome"\n${line}\n`);
    const check = block.items[1];
    assert.equal(check.kind, 'check');
    assert.equal(check.kind === 'check' && check.text, 'Try premium', line);
    assert.equal(check.kind === 'check' && check.literal, true);
    assert.equal(check.kind === 'check' && check.absent, true);
    assert.deepEqual(planJevLines(`1. Wait for "Welcome"\n${line}\n`), []);
  }
  const [positive] = blocks('✓ "Try premium"\n');
  assert.equal(positive.items[0].kind === 'check' && positive.items[0].absent, undefined);
  const [phrase] = blocks('1. Wait for "Welcome"\n✓ the promo card is not on screen\n');
  assert.equal(phrase.items[1].kind === 'check' && phrase.items[1].literal, false);
});

test('an absence check with no earlier positive line in its block refuses with the edit to make', () => {
  for (const markdown of [
    '✓ "Try premium" is not on screen\n',
    '1. Tap "home-search-btn"\n✓ "Try premium" is not on screen\n',
    '1. Wait for the home screen\n✓ "Try premium" is not on screen\n',
    '### A\n1. Wait for "Welcome"\n### B\n1. Tap "x"\n✓ "Try premium" is not on screen\n',
    '✓ "A" is not on screen\n✓ "Try premium" is not on screen\n',
  ]) {
    const parsed = parsePlan(markdown);
    assert.ok(parsed.refused, markdown);
    const [diagnostic] = planDiagnostics(parsed.refused);
    assert.equal(
      diagnostic.reason,
      'an absence check needs the intended screen named before it in its block',
    );
    assert.match(diagnostic.nextAction, /Wait for/);
  }
  for (const anchored of [
    'starts on: home-welcome\n✓ "Try premium" is not on screen\n1. Tap "x"\n',
    '✓ "Welcome"\n1. Tap "home-promo-close"\n✓ "Try premium" is not on screen\n',
  ])
    assert.ok(parsePlan(anchored).blocks, anchored);
  // A line naming the target itself cannot scope its absence: it is never on screen when the check passes.
  const selfOnly = parsePlan(
    '✓ "Try premium"\n1. Tap "home-promo-close"\n✓ "Try premium" is not on screen\n',
  );
  assert.ok(selfOnly.refused);
  assert.ok(
    parsePlan(
      '1. Wait for "home-welcome"\n✓ "Try premium"\n2. Tap "home-promo-close"\n✓ "Try premium" is not on screen\n',
    ).blocks,
  );
});

test('one read proves absence only from a complete read of the app with no carrier anywhere', () => {
  const anchor = { kind: 'wait', quoted: 'home-welcome' } as const;
  assert.deepEqual(absenceEvidence(home, 'Try premium', anchor), {
    verdict: 'absent',
  });
  assert.deepEqual(absenceEvidence(homeWithPromo, 'Try premium', anchor), {
    verdict: 'present',
    via: 'text',
  });
  assert.deepEqual(absenceEvidence(homeWithPromo, 'home-promo', anchor), {
    verdict: 'present',
    via: 'testID',
  });
  assert.deepEqual(absenceEvidence(homeWithPromo, 'premium', anchor), {
    verdict: 'present',
    via: 'text',
  });
  // A visible node of a kind that adds no literal text still shows the target.
  const banner = element('@banner', 'Try premium today', { kind: 'other' });
  assert.deepEqual(
    absenceEvidence(view([welcome, banner], { visibleText: ['Welcome'] }), 'Try premium', anchor),
    {
      verdict: 'present',
      via: 'label',
    },
  );
  const unsure = (screen: Screen, target = 'Try premium') =>
    absenceEvidence(screen, target, anchor);
  assert.deepEqual(
    unsure(view([welcome], { coverage: { native: 'incomplete', react: 'complete' } })),
    {
      verdict: 'unsure',
      cause: 'incomplete',
    },
  );
  assert.deepEqual(unsure(view([welcome], { unresolvedText: ['Try premium'] })), {
    verdict: 'unsure',
    cause: 'incomplete',
  });
  assert.deepEqual(unsure(view([welcome], { front: 'dialog' })), {
    verdict: 'unsure',
    cause: 'front',
  });
  const below = text('@promo', 'Try premium', {
    offscreen: true,
    visibilityEvidence: 'offscreen',
  });
  assert.deepEqual(unsure(view([welcome, below])), {
    verdict: 'unsure',
    cause: 'mounted',
  });
  const reactOnly: Element = {
    ...element('react:home-promo', ''),
    testID: 'home-promo',
  };
  delete reactOnly.label;
  assert.deepEqual(unsure(view([welcome, reactOnly]), 'home-promo'), {
    verdict: 'unsure',
    cause: 'mounted',
  });
  // Under the keyboard: the literal projection drops it, but it is still on the screen.
  const keyboardFrame = { x: 0, y: 500, width: 400, height: 300 };
  const covered = text('@promo', 'Try premium', {
    frame: { x: 0, y: 600, width: 400, height: 40 },
  } as Partial<Element>);
  const typing = view([welcome, covered], {
    keyboardVisible: true,
    keyboardFrame,
    uncoveredText: ['Welcome'],
    uncoveredLabelText: [],
    visibleText: ['Welcome', 'Try premium'],
  });
  assert.notEqual(unsure(typing).verdict, 'absent');
  // The anchor gone: the read is on another screen, whether or not the target shows there.
  assert.deepEqual(unsure(view([text('@tasks', 'Tasks')])), {
    verdict: 'unsure',
    cause: 'anchor',
  });
  assert.deepEqual(unsure(view([text('@tasks', 'Tasks'), promo])), {
    verdict: 'unsure',
    cause: 'anchor',
  });
  // Scrolled out of view, the anchor still scopes the read.
  const scrolledAnchor = text('@welcome', 'Welcome', {
    testID: 'home-welcome',
    offscreen: true,
    visibilityEvidence: 'offscreen',
  });
  assert.deepEqual(unsure(view([scrolledAnchor, text('@feed', 'Go to Feed')])), {
    verdict: 'absent',
  });
  assert.deepEqual(
    absenceEvidence(view([text('@tasks', 'Tasks')]), 'Try premium', {
      kind: 'check',
      text: 'Task',
    }),
    { verdict: 'absent' },
  );
});

// Intent: device QA saw "Pewter total" in plain sight pass as not on screen, because the app's text holds two direction
// marks nobody sees. The phone's list keeps the words in three places, and each alone must be enough.
test('direction marks in the app hide its words in no part of what the phone lists', () => {
  const inApp = 'Pewter \u2068total\u2069';
  const read = (elements: Element[], extra: Partial<Screen>) =>
    absenceEvidence(view(elements, extra), 'Pewter total', {
      kind: 'wait',
      quoted: 'home-welcome',
    });
  const lines = ['Welcome', inApp];
  assert.deepEqual(read([welcome], { visibleText: lines }), { verdict: 'present', via: 'text' });
  const group = element('@total', inApp, { kind: 'other' });
  assert.deepEqual(read([welcome, group], { visibleText: ['Welcome'] }), {
    verdict: 'present',
    via: 'label',
  });
  assert.deepEqual(read([welcome], { visibleText: ['Welcome'], paintedText: lines }), {
    verdict: 'unsure',
    cause: 'mounted',
  });
});

test('an absent target passes after absence holds across the settle window, sending nothing', async () => {
  const device = app(() => home);
  const ledger = await ledgerOf(PLAN, device.deps);
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
  assert.deepEqual(device.actions, []);
  const row = rowOf(ledger, 2)!;
  assert.equal(row.outcome, 'pass');
  assert.equal(row.kind, 'check');
  assert.ok((row.implicitWaitMs ?? 0) >= ABSENCE_SETTLE_MS - 200, `${row.implicitWaitMs}`);
});

test('a target that stays on screen fails at the end of the allowance with a definite reason', async () => {
  const device = app(() => homeWithPromo);
  const ledger = await ledgerOf(PLAN, device.deps);
  assert.equal(ledger.verdict, 'FAIL');
  assert.equal(ledger.failure?.step, 2);
  assert.equal(ledger.failure?.kind, 'step', 'a definite judgment');
  assert.ok(
    seenOf(ledger).includes(
      `\\"Try premium\\" is still on screen in visible text after the check's ${
        WAIT_BUDGET_MS / 1000
      } s allowance`,
    ),
    seenOf(ledger),
  );
  assert.deepEqual(device.actions, [], 'no recovery closes the card the check asserts gone');
});

test('a card that leaves after the tap passes once it has stayed gone; one that returns fails', async () => {
  const leaving = app((t, pressed) => {
    const at = pressed.get('@close');
    return at !== undefined && t > at + 2_000 ? home : homeWithPromo;
  });
  const markdown =
    '1. Wait for "home-welcome"\n2. Tap "home-promo-close"\n✓ "Try premium" is not on screen\n';
  const passed = await ledgerOf(markdown, leaving.deps);
  assert.equal(passed.verdict, 'PASS', JSON.stringify(passed.failure));
  assert.deepEqual(leaving.actions, ['press @close']);

  // Gone for one read, then back: a single absent read never passes.
  const flicker = app((t, pressed) => {
    const at = pressed.get('@close');
    return at !== undefined && t > at + 300 && t < at + 700 ? home : homeWithPromo;
  });
  const failed = await ledgerOf(markdown, flicker.deps);
  assert.equal(failed.verdict, 'FAIL');
  assert.ok(!failed.steps.some((row) => row.line === 3 && row.outcome === 'pass'));
  // Proven sends skip the press read-back window, leaving the returning card to the check itself.
  const proven = app((t, pressed) => {
    const at = pressed.get('@close');
    return at !== undefined && t > at + 300 && t < at + 700 ? home : homeWithPromo;
  });
  const press = proven.deps.press;
  proven.deps.press = async (ref, ...rest) => ({ ...(await press(ref, ...rest)), proven: true });
  const returned = await ledgerOf(markdown, proven.deps);
  assert.equal(returned.verdict, 'FAIL');
  assert.equal(returned.failure?.step, 3);
  assert.ok(seenOf(returned).includes('is still on screen'), seenOf(returned));
});

const PROVE_IT_GONE =
  'If a text that is not private shows only when this one is gone, check for that text instead. Otherwise keep this line, find in the report what kept it unsure, then re-run.';
const OTHER_SCREEN =
  'Add a Wait before this line for the screen the check is meant for, then re-run.';
const RUN_AGAIN = 'Re-run once; if it repeats, report the failure with the run id.';
// No line of a plan leaves the launcher, so a Wait alone would be advice that cannot work.
const BACK_TO_THE_APP =
  'return to the app from the picker in front of it, put a Wait for the intended screen before this line, then re-run';
const CLOSE_BY_HAND = 'close what is in front of the app before you re-run';
const CLOSE_WITH_A_STEP =
  'add a step before this line that answers or closes what is in front of the app';

test('uncertain reads never pass and end CHECK_UNSURE naming the cause and the step to take', async () => {
  const cases: [Screen, RegExp, string][] = [
    [
      view([welcome], {
        coverage: { native: 'incomplete', react: 'complete' },
      }),
      /last read of the screen was incomplete/,
      PROVE_IT_GONE,
    ],
    [
      view([welcome], { front: 'dialog' }),
      /a system dialog was in front of the app/,
      CLOSE_WITH_A_STEP,
    ],
    [
      view([welcome], { front: 'dev-menu' }),
      /the development menu was in front of the app/,
      CLOSE_WITH_A_STEP,
    ],
    [
      view([welcome], { front: 'dev-fab' }),
      /the development floating button was in front of the app/,
      CLOSE_BY_HAND,
    ],
    [view([welcome], { front: 'picker' }), /a picker was in front of the app/, BACK_TO_THE_APP],
    [
      view([
        welcome,
        text('@p', 'Try premium', {
          offscreen: true,
          visibilityEvidence: 'offscreen',
        }),
      ]),
      /still mounted, so it is not proven gone/,
      PROVE_IT_GONE,
    ],
    [
      view([text('@tasks', 'Tasks')]),
      /\\"home-welcome\\" from line 1, the screen it is checked on, was not on the last read/,
      OTHER_SCREEN,
    ],
    [
      view([text('@tasks', 'Tasks'), promo]),
      /from line 1, the screen it is checked on/,
      OTHER_SCREEN,
    ],
  ];
  for (const [screen, cause, next] of cases) {
    let reads = 0;
    // The anchor Wait passes on its own first read; every read of the absence check is the uncertain one.
    const device = app(() => (reads++ === 0 ? home : screen));
    const ledger = await ledgerOf(PLAN, device.deps);
    assert.equal(ledger.verdict, 'FAIL', JSON.stringify(screen));
    assert.equal(ledger.failure?.step, 2);
    assert.notEqual(ledger.failure?.kind, 'step', 'uncertainty is never a definite failure');
    assert.ok(seenOf(ledger).includes('CHECK_UNSURE: the absence of'), seenOf(ledger));
    assert.match(seenOf(ledger), cause);
    assert.equal(ledger.failure?.suggestion, next);
    assert.deepEqual(device.actions, [], 'no recovery runs for an absence check');
  }
});

// Intent: the printed advice must work when followed. A Wait it once named passed on the app behind the open menu, and
// the same check stopped with the same advice.
test('a Tap on the close button of the development menu lets the check after it pass', async () => {
  const menuClose = element('@menu-close', 'Close');
  const device = app((_, pressed) =>
    pressed.has('@menu-close') ? home : view([menuClose, welcome], { front: 'dev-menu' }),
  );
  const followed = '1. Wait for "home-welcome"\n2. Tap "Close"\n✓ "Try premium" is not on screen\n';
  const ledger = await ledgerOf(followed, device.deps);
  assert.equal(ledger.verdict, 'PASS', seenOf(ledger));
  assert.deepEqual(device.actions, ['press @menu-close']);
});

// Intent: the advice sends the reader to the line that stopped, which is the login block's, not the plan's.
test('an unsure check in the saved login block carries its step to the interrupted line and names the block', async () => {
  const expired = text('@expired', 'Session expired');
  const hiddenPromo = text('@p', 'Try premium', {
    offscreen: true,
    visibilityEvidence: 'offscreen',
  });
  for (const [checked, next] of [
    [view([welcome, expired, hiddenPromo]), PROVE_IT_GONE],
    [view([expired]), OTHER_SCREEN],
    [view([welcome, expired], { front: 'dev-menu' }), CLOSE_WITH_A_STEP],
  ] as const) {
    let reads = 0;
    // The third read is the login's own Wait; its check reads after it.
    const device = app(() => (reads++ < 3 ? view([welcome, expired]) : checked));
    device.deps.login = {
      marker: { text: 'Session expired' },
      block: { ...blocks(PLAN)[0], slug: 'login' },
    };
    const ledger = await ledgerOf('1. Tap "Settings"\n', device.deps);
    assert.equal(ledger.verdict, 'FAIL');
    assert.equal(ledger.failure?.step, 1);
    assert.match(seenOf(ledger), /the login block did not pass: .*CHECK_UNSURE/);
    assert.equal(ledger.failure?.suggestion, `in the saved login block: ${next}`);
  }
});

test('a plan that may answer nothing is told to close what is in front before the next run', async () => {
  for (const [front, next] of [
    ['dialog', CLOSE_BY_HAND],
    ['dev-menu', CLOSE_BY_HAND],
    ['picker', BACK_TO_THE_APP],
  ] as const)
    for (const limit of [
      { readOnly: true },
      { interaction: navigationOnly([]) },
    ] as Partial<WalkerDeps>[]) {
      let reads = 0;
      const device = app(() => (reads++ === 0 ? home : view([welcome], { front })));
      const ledger = await ledgerOf(PLAN, { ...device.deps, ...limit });
      assert.equal(ledger.verdict, 'FAIL');
      assert.equal(ledger.failure?.suggestion, next, `${front} ${Object.keys(limit)[0]}`);
      assert.deepEqual(device.actions, []);
    }
});

test('a sighting with no time left for a pass fails definitely; a late absent or stalled read does not', async () => {
  // The card stays on screen. Each read takes readMs(n) and honours its budget: one the budget cannot fit is cut
  // at the deadline, and from read stallAt on every read hangs until it is cut.
  const run = (readMs: (n: number) => number, stallAt = Infinity) => {
    let reads = 0;
    const device = app(() => homeWithPromo);
    device.deps.captureScreen = async (options) => {
      const n = reads++;
      const ms = readMs(n);
      const budget = options?.budgetMs ?? Infinity;
      if (n >= stallAt || budget < ms) {
        await device.deps.sleep(Math.min(budget, WAIT_BUDGET_MS));
        throw new CaptureDeadline();
      }
      await device.deps.sleep(ms);
      return homeWithPromo;
    };
    return ledgerOf(PLAN, device.deps);
  };
  for (const ms of [300, 1_000]) {
    const late = await run(() => ms);
    assert.equal(
      late.failure?.kind,
      'step',
      `${ms} ms reads: the card was seen too late for a pass`,
    );
    assert.ok(seenOf(late).includes('is still on screen'), seenOf(late));
    assert.equal(late.failure?.suggestion, undefined, 'a definite failure is no unsure check');
  }
  // A card that leaves just before the allowance ends is seen gone on a late read: unsettled, not still visible.
  const leavesLate = app((t) => (t < WAIT_BUDGET_MS - 600 ? homeWithPromo : home), 300);
  const late = await ledgerOf(PLAN, leavesLate.deps);
  assert.notEqual(late.failure?.kind, 'step', 'a late read saw the card gone');
  assert.match(seenOf(late), /did not stay unchanged without it/);
  assert.equal(late.failure?.suggestion, PROVE_IT_GONE);
  // Read 0 is the anchor Wait; read 1 is the absence check's first read, which sees the card.
  for (const first of [100, 5_000]) {
    const ledger = await run((n) => (n === 1 ? first : 100), 2);
    assert.equal(ledger.verdict, 'FAIL');
    assert.equal(ledger.failure?.step, 2);
    assert.notEqual(
      ledger.failure?.kind,
      'step',
      `a ${first} ms sighting followed by a stalled read is not a verdict about the app`,
    );
    assert.match(seenOf(ledger), /CHECK_UNSURE: the absence of .*did not finish/);
    assert.equal(ledger.failure?.suggestion, RUN_AGAIN);
  }
});

// Intent: the check sends its quoted words into the private React read.
test('only the absence check sends its quoted words with the read', async () => {
  const device = app(() => home);
  const inner = device.deps.captureScreen;
  const asked: (string | undefined)[] = [];
  device.deps.captureScreen = async (options) => {
    asked.push(options?.absent);
    return inner(options);
  };
  assert.equal((await ledgerOf(PLAN, device.deps)).verdict, 'PASS');
  assert.equal(asked[0], undefined, 'the anchor Wait asks nothing');
  assert.deepEqual([...new Set(asked.slice(1))], ['Try premium']);
});

// Intent: the message names what could not be read.
test('hidden views QaReN cannot read end unsure with their number and kind, not as an incomplete read', async () => {
  const unread = {
    role: null,
    roleSource: 'none',
    capabilities: {},
    hidden: true,
    words: 'unread',
  } as const;
  const node = (hostIndex: number, hostType: string) => ({
    hostIndex,
    parentHostIndex: null,
    rootIndex: 0,
    hostType,
    text: { kind: 'none' },
  });
  const nodes = [node(0, 'RNCWebView'), node(1, 'AndroidTextInput')] as HostTypography['nodes'];
  const evidence = {
    ...reactRead([unread, unread] as never, typography(nodes)),
    wordsOf: 'Try premium',
  };
  const device = app(() => view([welcome], { reactHostEvidence: evidence }));
  const seen = seenOf(await ledgerOf(PLAN, device.deps));
  assert.match(
    seen,
    /cannot read all words of 2 views that are hidden, have no size or may be missing from the phone's list \(RNCWebView, AndroidTextInput\)/,
  );
  assert.doesNotMatch(seen, /incomplete/);
});

test('absence on a screen that keeps changing never settles and ends CHECK_UNSURE', async () => {
  let reads = 0;
  const device = app(() => view([welcome, text('@clock', `Tick ${reads++}`)]));
  const ledger = await ledgerOf(PLAN, device.deps);
  assert.equal(ledger.verdict, 'FAIL');
  assert.match(seenOf(ledger), /did not stay unchanged without it/);
  assert.notEqual(ledger.failure?.kind, 'step');
});

test('absence checks run the same with recovery off, as in a saved login block', async () => {
  const [block] = blocks(PLAN);
  const walk = (screen: Screen) =>
    walkBlock(block, app(() => screen).deps, 0, [], undefined, undefined, { recover: false });
  const failed = await walk(homeWithPromo);
  assert.ok(failed.failure, 'the card on screen fails');
  assert.match(JSON.stringify(failed.failure?.seen), /is still on screen/);
  const passed = await walk(home);
  assert.equal(passed.failure, undefined, JSON.stringify(passed.failure));
  assert.ok(passed.rows.some((row) => row.line === 2 && row.outcome === 'pass'));
});

test('an incomplete native snapshot on the last read refuses as a Wait does', async () => {
  let reads = 0;
  const device = app(() => home);
  const inner = device.deps.captureScreen;
  device.deps.captureScreen = async (options) => {
    const screen = await inner(options);
    if (reads++ > 0) throw new NativeSnapshotIncomplete(3, ['timeout']);
    return screen;
  };
  const result = (await runPlan(blocks(PLAN), device.deps)) as Ledger & { code?: string };
  assert.equal(result.verdict, 'REFUSED', JSON.stringify(result.failure));
  assert.equal(result.code, 'NATIVE_SNAPSHOT_INCOMPLETE');
  assert.notEqual(rowOf(result, 2)?.outcome, 'pass', 'the absence line never passes');
});

test('a saved block stores the absence check as assertNotVisible and matches only that plan line', () => {
  const [block] = blocks(PLAN);
  const rows = block.items.map(
    (item): LedgerRow => ({
      block: block.slug,
      line: item.line,
      text: item.raw,
      attempt: 1,
      kind: item.kind === 'check' ? 'check' : 'step',
      resolvedBy: 'exact',
      t: 1,
      outcome: 'pass',
      ...(item.kind === 'wait' ? { selector: { id: 'home-welcome' } } : {}),
    }),
  );
  const result = serializeBlock(block, rows, {
    appId: 'com.example.app',
    platform: 'ios',
  });
  assert.ok('yaml' in result, JSON.stringify(result));
  assert.match(result.yaml, /- assertNotVisible: \{ text: "Try premium" \}/);
  assert.doesNotMatch(result.yaml, /assertVisible/);
  const stored = readBlock(result.yaml);
  assert.ok(!('invalid' in stored), JSON.stringify(stored));
  assert.equal(stored.steps[1].absent, true);
  assert.ok(storedMatches(block, stored));
  const [positive] = blocks('1. Wait for "home-welcome"\n✓ "Try premium"\n');
  assert.ok(
    !storedMatches(positive, {
      ...stored,
      steps: [stored.steps[0], { ...stored.steps[1], raw: positive.items[1].raw }],
    }),
  );
});

test('a saved login block rebuilds the absence check as an absence check', () => {
  const [block] = blocks(PLAN);
  const rows = block.items.map(
    (item): LedgerRow => ({
      block: block.slug,
      line: item.line,
      text: item.raw,
      attempt: 1,
      kind: item.kind === 'check' ? 'check' : 'step',
      resolvedBy: 'exact',
      t: 1,
      outcome: 'pass',
      ...(item.kind === 'wait' ? { selector: { id: 'home-welcome' } } : {}),
    }),
  );
  const result = serializeBlock(block, rows, {
    appId: 'com.example.app',
    platform: 'ios',
  });
  assert.ok('yaml' in result);
  const stored = readBlock(result.yaml);
  assert.ok(!('invalid' in stored));
  const rebuilt = loginBlock(block.slug, stored);
  const check = rebuilt.items[1];
  assert.equal(check.kind, 'check');
  assert.equal(check.kind === 'check' && check.absent, true);
  assert.equal(check.kind === 'check' && check.literal, true);
});

test("an earlier step's recovery does not close the card a later absence check names", async () => {
  const interrupted = view([promo, element('@dismiss', 'Close')]);
  const walk = async (absent: string) => {
    const device = app((_t, pressed) => (pressed.has('@dismiss') ? home : interrupted));
    const ledger = await ledgerOf(
      `1. Wait for "home-welcome"\n✓ "${absent}" is not on screen\n`,
      device.deps,
    );
    return { ledger, actions: device.actions };
  };
  const control = await walk('sold-out-banner');
  assert.deepEqual(control.actions, ['press @dismiss'], 'an unrelated interruption is closed');
  assert.equal(control.ledger.verdict, 'PASS', JSON.stringify(control.ledger.failure));

  const guarded = await walk('home-promo');
  assert.deepEqual(guarded.actions, [], 'the card the plan asserts gone stays for the check');
  assert.equal(guarded.ledger.verdict, 'FAIL');
  assert.equal(guarded.ledger.failure?.step, 1);
});

test('a view hidden from accessibility is read from React text, and missing React text never proves absence', () => {
  const anchor = { kind: 'wait', quoted: 'home-welcome' } as const;
  const hiddenHost = {
    role: null,
    roleSource: 'none',
    capabilities: {},
    hidden: true,
  } as ReactHostEvidence['hosts'][number];
  const promoText = (index: number): HostTypography['nodes'][number] => ({
    hostIndex: index,
    parentHostIndex: null,
    rootIndex: 0,
    hostType: 'RCTText',
    text: {
      kind: 'block',
      content: 'Try premium',
      runs: [{ start: 0, end: 11, fontSize: 14 }],
      scaling: { allowFontScaling: true, maxFontSizeMultiplier: 0 },
    },
  });
  // iOS leaves the hidden card out of the native tree; React's per-host text still carries it.
  const hidden = view([welcome], {
    reactHostEvidence: reactRead([hiddenHost], typography([promoText(0)])),
  });
  assert.deepEqual(absenceEvidence(hidden, 'Try premium', anchor), {
    verdict: 'unsure',
    cause: 'mounted',
  });
  const hiddenById = view([welcome], {
    reactHostEvidence: reactRead([{ ...hiddenHost, testID: 'home-promo' }]),
  });
  assert.deepEqual(absenceEvidence(hiddenById, 'home-promo', anchor), {
    verdict: 'unsure',
    cause: 'mounted',
  });
  // Words React shows and the phone's list lacks may be in plain sight, so they are not gone.
  const shown = view([welcome], {
    reactHostEvidence: reactRead(
      [{ ...hiddenHost, hidden: undefined }],
      typography([promoText(0)]),
    ),
  });
  assert.deepEqual(absenceEvidence(shown, 'Try premium', anchor), {
    verdict: 'unsure',
    cause: 'mounted',
  });

  // The app answers for the quoted words, one code per hidden host.
  const answered = (words: 'clear' | 'unread', node: HostTypography['nodes'][number]) =>
    view([welcome], {
      reactHostEvidence: {
        ...reactRead([{ ...hiddenHost, words }], typography([node])),
        wordsOf: 'Try premium',
      },
    });
  // React marks text it cannot read, such as animated text, as unsupported inside an otherwise complete read.
  const unreadable = answered('unread', { ...promoText(0), text: { kind: 'unsupported' } });
  assert.deepEqual(absenceEvidence(unreadable, 'Try premium', anchor), {
    verdict: 'unsure',
    cause: 'hidden-unread',
    views: 1,
    types: ['RCTText'],
  });
  // Without an answer for these words, a hidden labelled view (an image labelled "Try premium") cannot be ruled out.
  for (const authoredLabel of ['present', 'unknown'] as const) {
    const labelled = view([welcome], {
      reactHostEvidence: reactRead(
        [hiddenHost],
        typography([
          {
            ...promoText(0),
            hostType: 'RCTImageView',
            accessibility: { accessible: 'absent', authoredLabel },
            text: { kind: 'none' },
          },
        ]),
      ),
    });
    assert.deepEqual(absenceEvidence(labelled, 'Try premium', anchor), {
      verdict: 'unsure',
      cause: 'react',
    });
  }
  const unlabelled = answered('clear', {
    ...promoText(0),
    hostType: 'RCTView',
    accessibility: { accessible: 'absent', authoredLabel: 'absent' },
    text: { kind: 'none' },
  });
  assert.deepEqual(absenceEvidence(unlabelled, 'Try premium', anchor), { verdict: 'absent' });
  // A hidden nested text run carries its owner's words.
  const nested = view([welcome], {
    reactHostEvidence: reactRead(
      [{ ...hiddenHost, hidden: undefined }, hiddenHost],
      typography([
        promoText(0),
        { ...promoText(1), parentHostIndex: 0, text: { kind: 'inline', ownerHostIndex: 0 } },
      ]),
    ),
  });
  assert.deepEqual(absenceEvidence(nested, 'Try premium', anchor), {
    verdict: 'unsure',
    cause: 'mounted',
  });

  // Without complete React text a hidden card cannot be ruled out.
  for (const reactHostEvidence of [
    undefined,
    { ...reactRead(), complete: false },
    reactRead([], typography([], false)),
    { hosts: [], complete: true },
  ]) {
    const partial = view([welcome], { reactHostEvidence });
    assert.deepEqual(absenceEvidence(partial, 'Try premium', anchor), {
      verdict: 'unsure',
      cause: 'react',
    });
    // An installed release build has no React evidence at all; its limit is the native tree.
    assert.deepEqual(absenceEvidence(partial, 'Try premium', anchor, 'unavailable'), {
      verdict: 'absent',
    });
  }
});

test('a walk without React text ends unsure, and an installed release build reads the native tree', async () => {
  const bare = view([welcome], { reactHostEvidence: undefined });
  const dev = app(() => bare);
  const unsure = await ledgerOf(PLAN, dev.deps);
  assert.notEqual(unsure.verdict, 'PASS');
  assert.match(
    seenOf(unsure),
    /CHECK_UNSURE: the absence of \\"Try premium\\" was not proven: the last read of the screen was incomplete/,
  );
  const release = app(() => bare);
  release.deps.releaseApp = true;
  const passed = await ledgerOf(PLAN, release.deps);
  assert.equal(passed.verdict, 'PASS', JSON.stringify(passed.failure));
});

test('press verification reads an absence check without React text, as its reads carry none', () => {
  const [, check] = blocks(PLAN)[0].items;
  const bare = (screen: Screen): Screen => ({ ...screen, reactHostEvidence: undefined });
  assert.equal(recoveredPressProven(check, bare(homeWithPromo), bare(home), bare(home)), true);
  assert.equal(
    recoveredPressProven(check, bare(homeWithPromo), bare(homeWithPromo), bare(home)),
    false,
    'the card still there after the press proves nothing',
  );
});

test('a card taller than its visible area is on screen once it fills half of that area, as a Wait counts it', () => {
  // iPhone portrait frames: a 758 pt scroll area under a header, holding a card taller than the area.
  const full = { x: 0, y: 0, width: 402, height: 874 };
  const list = { x: 0, y: 116, width: 402, height: 758 };
  const tall = (y: number): Screen => {
    const nodes: Omit<NativeNode, 'ref' | 'index'>[] = [
      { type: 'Application', rect: full, depth: 0 },
      { type: 'Window', rect: full, depth: 1, parentIndex: 0 },
      {
        type: 'StaticText',
        rect: { x: 16, y: 60, width: 200, height: 40 },
        label: 'Welcome',
        identifier: 'home-welcome',
        depth: 2,
        parentIndex: 1,
      },
      { type: 'ScrollView', rect: list, depth: 2, parentIndex: 1 },
      {
        type: 'Other',
        rect: { x: 16, y, width: 370, height: 1406 },
        identifier: 'promo-card',
        label: 'Premium offer',
        depth: 3,
        parentIndex: 3,
      },
    ];
    const screen = join(
      nodes.map((node, index) => ({ hittable: true, ...node, index, ref: `@${index}` })),
      [],
    );
    screen.coverage = { native: 'complete', react: 'complete' };
    screen.keyboardVisible = false;
    return screen;
  };
  const anchor = { kind: 'wait', quoted: 'home-welcome' } as const;
  const shown = tall(200);
  assert.equal(shown.elements.find((e) => e.testID === 'promo-card')?.offscreen, true);
  assert.deepEqual(absenceEvidence(shown, 'promo-card', anchor), {
    verdict: 'present',
    via: 'testID',
  });
  assert.deepEqual(absenceEvidence(shown, 'Premium offer', anchor), {
    verdict: 'present',
    via: 'label',
  });
  // A sliver under half the area is not shown, and still carries the target, so it proves nothing either way.
  assert.deepEqual(absenceEvidence(tall(874 - 74), 'promo-card', anchor), {
    verdict: 'unsure',
    cause: 'mounted',
  });
});

// A replayed Wait that quotes words looks for them, and the absence check is scoped by that line, not by its testID.
// Real iOS Test App reads: the banner, where Wait for "Quick add" saves testID quick-add-fab, and the notification
// reminder, read when the check runs after the Wait. Whether that Wait overlaps the absent target is decided by the
// plan's words, so a stored ID cannot drop it (leaving an older line or none) or make an overlapping Wait eligible.
const quickAdd = (() => {
  const { joinArgs: a } = JSON.parse(
    readFileSync(
      new URL('../../fixtures/ios-card-close/wait-timeout.json', import.meta.url),
      'utf8',
    ),
  );
  const banner = join(
    a.nodes,
    a.digest,
    a.front,
    a.coverage,
    validateReactHostEvidence(a.reactHostEvidence),
    a.nativePresence,
    a.nativeAcquisition,
  );
  banner.captureCoverage = { native: a.nativeAcquisition, react: a.coverage.react };
  const reminder = replayCapture(
    new URL('../../fixtures/ios-optin-modal/launch-presence.json', import.meta.url),
  );
  return { banner, reminder };
})();

// One plan through a fresh walk, a save on the banner, then the stored block as a replay and as a login block.
async function savedRounds(plan: string, waitLine: number, afterWait: Screen) {
  const { banner } = quickAdd;
  const store = {
    appRoot: mkdtempSync(joinPath(tmpdir(), 'absence-anchor-')),
    appId: 'com.rndevagent.testapp',
    platform: 'ios' as const,
  };
  const deps = (line: number, after: Screen) => {
    const fixture = walker(
      [],
      scriptedJudge(() => assert.fail('no model request')),
    );
    fixture.deps.platform = 'ios';
    fixture.deps.captureScreen = async () => (fixture.rows.at(-1)?.line === line ? after : banner);
    return fixture.deps;
  };
  const run = async (after: Screen) =>
    (await runPlan(blocks(plan), deps(waitLine, after), [], store)) as Ledger;
  const fresh = await run(afterWait);
  const saved = await run(banner);
  assert.equal(fresh.blocks?.[0].source, 'discovered');
  assert.equal(saved.verdict, 'PASS', JSON.stringify(saved.failure));
  assert.deepEqual(rowOf(saved, waitLine)?.selector, { id: 'quick-add-fab' });
  const [block] = blocks(plan);
  const text = loadBlock(store.appRoot, block.slug);
  assert.ok(text);
  const stored = readBlock(text);
  assert.ok(!('invalid' in stored), JSON.stringify(stored));
  const login = loginBlock(block.slug, stored);
  const loginWaitLine = block.items.findIndex((item) => item.line === waitLine) + 1;
  const walkLogin = (after: Screen) =>
    walkBlock(login, deps(loginWaitLine, after), 0, [], undefined, undefined, { recover: false });
  const anchorLine = (b: Block) => absenceAnchor(b.items, b.items.at(-1) as never)?.line;
  return {
    fresh,
    replay: await run(afterWait),
    replayBanner: await run(banner),
    login: await walkLogin(afterWait),
    loginBanner: await walkLogin(banner),
    anchors: {
      fresh: anchorLine(block),
      replay: anchorLine(replayBlock(block, stored)),
      login: anchorLine(login),
    },
    loginLine: (line: number) => block.items.findIndex((item) => item.line === line) + 1,
  };
}

test('a saved block scopes an absence check by the Wait the plan wrote, not the testID it stored', async () => {
  for (const earlier of ['', '1. Wait for "Maybe later"\n', '✓ "Maybe later"\n']) {
    const plan =
      `### Anchor case\n${earlier}${earlier.startsWith('1.') ? 2 : 1}. Wait for "Quick add" to appear\n` +
      '✓ "quick-add" is not on screen\n';
    const waitLine = earlier ? 3 : 2;
    const r = await savedRounds(plan, waitLine, quickAdd.reminder);
    const cites = (line: number) => new RegExp(`" from line ${line}, the screen it is checked on`);
    const variant = JSON.stringify(earlier);
    assert.equal(r.replay.blocks?.[0].source, 'replayed');
    assert.equal(r.fresh.verdict, 'FAIL');
    assert.match(String(rowOf(r.fresh, waitLine + 1)?.reason), cites(waitLine));
    assert.equal(r.replay.verdict, 'FAIL', `${variant} replay passed`);
    assert.match(String(rowOf(r.replay, waitLine + 1)?.reason), cites(waitLine));
    assert.ok(r.login.failure, `${variant} login block passed`);
    assert.match(JSON.stringify(r.login.failure), cites(r.loginLine(waitLine)));
    assert.equal(r.replayBanner.blocks?.[0].source, 'replayed');
    assert.equal(r.replayBanner.verdict, 'PASS', JSON.stringify(r.replayBanner.failure));
    assert.equal(r.loginBanner.failure, undefined, JSON.stringify(r.loginBanner.failure));
  }
});

test('a Wait whose words overlap the absent target stays skipped on replay though its testID does not', async () => {
  const plan =
    '### Anchor case\n1. Wait for "Maybe later"\n2. Wait for "Quick add" to appear\n' +
    '✓ "Quick add details" is not on screen\n';
  const r = await savedRounds(plan, 3, quickAdd.banner);
  assert.deepEqual(r.anchors, { fresh: 2, replay: 2, login: 1 });
  assert.equal(r.replay.blocks?.[0].source, 'replayed');
  assert.equal(r.replay.verdict, 'PASS', JSON.stringify(r.replay.failure));
  assert.equal(r.login.failure, undefined, JSON.stringify(r.login.failure));
});

// Intent: "Bronze total" passed as not on screen while a TouchableOpacity spoken as something else drew it in plain
// sight. This real iOS read holds the same shape: nothing is hidden, and a button drawing "X" is spoken "Maybe later".
test('the drawn words of a button spoken under another label never prove them gone', () => {
  const { joinArgs: a } = JSON.parse(
    readFileSync(
      new URL('../../fixtures/ios-card-close/wait-timeout.json', import.meta.url),
      'utf8',
    ),
  );
  const evidence = markDrawnWords(validateReactHostEvidence(a.reactHostEvidence, 'X'), a.digest);
  assert.equal(
    evidence?.hosts.some((host) => host.hidden),
    false,
  );
  const screen = join(
    a.nodes,
    a.digest,
    a.front,
    a.coverage,
    evidence,
    a.nativePresence,
    a.nativeAcquisition,
  );
  assert.deepEqual(absenceEvidence(screen, 'X', undefined, 'required', 'ios'), {
    verdict: 'unsure',
    cause: 'mounted',
  });
});

// The README: beside a view without a size, a check stays unsure behind an alert of the app, since iOS may leave out more
// than it lists there. An alert without a title hides as much.
test('beside a view without a size an iOS alert without a title keeps the check unsure', () => {
  const closedSheet = {
    hostIndex: 0,
    parentHostIndex: null,
    rootIndex: 0,
    hostType: 'RCTView',
    rect: { x: 0, y: 844, width: 390, height: 0 },
    text: { kind: 'none' },
  } as const;
  const read = {
    ...reactRead([{ testID: 'closed-sheet', words: 'clear' }], typography([closedSheet])),
    wordsOf: 'Card declined',
  };
  const screen = { ...untitledReading('untitled-alerts-identical'), reactHostEvidence: read };
  assert.deepEqual(absenceEvidence(screen, 'Card declined', undefined, 'required', 'ios'), {
    verdict: 'unsure',
    cause: 'hidden-unread',
    views: 1,
    types: ['alert'],
    sizeless: ['closed-sheet'],
  });
});
