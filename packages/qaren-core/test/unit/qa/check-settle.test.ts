import '../../helpers/private-tmp.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePlan } from '../../../dist/qa/plan.js';
import type { Block } from '../../../dist/qa/plan.js';
import type { Element, Screen } from '../../../dist/qa/screen.js';
import type { Ledger, LedgerRow } from '../../../dist/qa/ledger.js';
import { NativeSnapshotIncomplete } from '../../../dist/qa/private-input.js';
import { WAIT_BUDGET_MS, runPlan, walkBlock, type WalkerDeps } from '../../../dist/qa/walker.js';
import { hiddenCard } from './ios-hidden-card-captures.ts';
import { element, scriptedJudge } from './judgment-fixtures.ts';

function blocks(markdown: string): Block[] {
  const parsed = parsePlan(markdown);
  assert.ok(parsed.blocks, JSON.stringify(parsed.refused));
  return parsed.blocks;
}

const view = (elements: Element[], extra: Partial<Screen> = {}): Screen => ({
  front: 'app',
  elements,
  visibleText: elements.map((e) => e.label ?? ''),
  coverage: { native: 'complete', react: 'complete' },
  ...extra,
});

const text = (ref: string, label: string, testID?: string): Element =>
  element(ref, label, { kind: 'text', ...(testID ? { testID } : {}) });
const draftTitle = text('@draft', 'Save draft', 'qa-slow-draft');
const reviewTitle = text('@review', 'Review saved draft', 'qa-slow-review');
const save = element('@save', 'Save', { testID: 'qa-slow-primary' });
const busySave = element('@save', 'Save', { testID: 'qa-slow-primary', disabled: true });
const proceed = element('@continue', 'Continue', { testID: 'qa-slow-continue' });

interface App {
  deps: WalkerDeps;
  actions: string[];
  shots: string[];
  clock: () => number;
  startOf: (line: number) => number | undefined;
}

// The screen is a function of the clock and of what was pressed when; only reads and sleep advance time.
function app(
  render: (t: number, pressedAt: Map<string, number>) => Screen,
  extra: Partial<WalkerDeps> & { readMs?: number } = {},
): App {
  const { readMs = 100, ...rest } = extra;
  const actions: string[] = [];
  const shots: string[] = [];
  const starts = new Map<number, number>();
  const pressedAt = new Map<string, number>();
  let time = 0;
  const deps: WalkerDeps = {
    judge: scriptedJudge(() => assert.fail('a literal plan must never ask Jev')),
    async captureScreen() {
      time += readMs;
      return render(time, pressedAt);
    },
    async press(ref) {
      actions.push(`press ${ref}`);
      if (!pressedAt.has(ref)) pressedAt.set(ref, time);
      return { ok: true, proven: false };
    },
    async fill(ref, value) {
      actions.push(`fill ${ref} ${value}`);
      return { ok: true, proven: true };
    },
    async scroll(direction) {
      actions.push(`scroll ${direction}`);
      return { ok: true, proven: false };
    },
    async back() {
      actions.push('back');
      return { ok: true, proven: false };
    },
    async dialog(action) {
      actions.push(`dialog ${action}`);
      return { ok: true, proven: true };
    },
    async hideDevMenu() {
      return { ok: true, proven: true };
    },
    async screenshot(name) {
      shots.push(name);
      return name;
    },
    now: () => time,
    async sleep(ms) {
      time += ms;
    },
    start: (event) => {
      if (!starts.has(event.line)) starts.set(event.line, event.t);
    },
    row: () => {},
    ...rest,
  };
  return {
    deps,
    actions,
    shots,
    clock: () => time,
    startOf: (line) => starts.get(line),
  };
}

// Save turns busy at once; the review screen arrives `delay` ms after the press.
const slowSave =
  (delay: number) =>
  (t: number, pressed: Map<string, number>): Screen => {
    const at = pressed.get('@save');
    if (at === undefined) return view([draftTitle, save]);
    return t < at + delay ? view([draftTitle, busySave]) : view([reviewTitle, proceed]);
  };

const PLAN = '1. Tap "qa-slow-primary"\n✓ "Review saved draft"\n';

const ledgerOf = async (markdown: string, deps: WalkerDeps): Promise<Ledger> =>
  (await runPlan(blocks(markdown), deps)) as Ledger;

const rowsOf = (ledger: Ledger, line: number): LedgerRow[] =>
  ledger.steps.filter((row) => row.line === line);

const seenOf = (ledger: Ledger): string => JSON.stringify(ledger.failure?.seen);

const ALLOWANCE = `; the check did not find it within its ${WAIT_BUDGET_MS / 1000} s allowance`;
const ONE_MORE_READ = `${ALLOWANCE} or in one more read after recovery`;
// Intent: the next action of a check QaReN could not decide names the step to take.
const OTHER_TEXT =
  'Instead of this line, check for another text that this screen shows in full, then re-run.';
const RECOVERY_UNREAD = '; recovery could not read the whole screen, so nothing was dismissed';

// The device refuses one read during the wait, after the Tap, as an incomplete snapshot.
function incompleteOnce(device: App): () => boolean {
  let thrown = false;
  const inner = device.deps.captureScreen;
  device.deps.captureScreen = async (options) => {
    const screen = await inner(options);
    if (!thrown && device.actions.length === 1 && device.clock() > 2_500) {
      thrown = true;
      throw new NativeSnapshotIncomplete(3, ['timeout']);
    }
    return screen;
  };
  return () => thrown;
}

// C1 · fails on: base (FAIL); W11 (no implicitWaitMs); W10 (stale screenshot on the pass row)
test('C1: a literal check right after a Tap passes when its text arrives within the allowance', async () => {
  const device = app(slowSave(6_000));
  const ledger = await ledgerOf(PLAN, device.deps);
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
  assert.deepEqual(device.actions, ['press @save'], 'the wait sends nothing');
  const check = rowsOf(ledger, 2);
  assert.equal(check.length, 1, JSON.stringify(check));
  assert.equal(check[0].outcome, 'pass');
  assert.equal(check[0].attempt, 1);
  assert.ok(
    check[0].implicitWaitMs !== undefined && check[0].implicitWaitMs > 0,
    `implicitWaitMs ${check[0].implicitWaitMs}`,
  );
  assert.equal(
    check[0].interruption,
    undefined,
    'a veto on the failed read says nothing about the pass',
  );
  assert.equal(check[0].screenshot, device.shots.at(-1), 'the pass row shows the passing read');
  assert.equal(rowsOf(ledger, 1).length, 1);
});

// C2 · fails on: base (no clause, no implicitWaitMs)
test('C2: a literal check whose text never arrives fails at the end of the allowance with its clause', async () => {
  const device = app(slowSave(60_000));
  const ledger = await ledgerOf(PLAN, device.deps);
  assert.equal(ledger.verdict, 'FAIL');
  assert.equal(ledger.failure?.step, 2);
  assert.deepEqual(device.actions, ['press @save']);
  const seen = seenOf(ledger);
  assert.ok(seen.includes('\\"Review saved draft\\" is not satisfied on screen' + ALLOWANCE), seen);
  const row = rowsOf(ledger, 2).at(-1)!;
  assert.equal(row.outcome, 'fail');
  assert.ok((row.implicitWaitMs ?? 0) >= 10_000, `implicitWaitMs ${row.implicitWaitMs}`);
  assert.equal(ledger.failure?.kind, 'step');
  const control = ledger.failure?.screen?.controls.find((c) => c.id === 'qa-slow-primary');
  assert.equal(control?.enabled, false, 'failure.screen is the newest read');
  // One screenshot at the check's first decision, one after the wait for the failure.
  const checkShots = device.shots.slice(device.shots.indexOf(rowsOf(ledger, 1)[0].screenshot!) + 1);
  assert.equal(checkShots.length, 2, JSON.stringify(device.shots));
  assert.equal(ledger.failure?.screenshot, checkShots[1], 'the screenshot shows the newest read');
});

// C3 · fails on: W5 (allowance counted from the wait's own start)
test('C3: the allowance counts from the check attempt start, so slow reads before the wait shorten it', async () => {
  const device = app(slowSave(60_000), { readMs: 1_500 });
  const ledger = await ledgerOf(PLAN, device.deps);
  assert.equal(ledger.verdict, 'FAIL');
  assert.ok(seenOf(ledger).includes(ALLOWANCE), seenOf(ledger));
  assert.equal(ledger.failure?.kind, 'step');
  const start = device.startOf(2);
  assert.ok(start !== undefined);
  const spent = device.clock() - start;
  assert.ok(
    spent >= WAIT_BUDGET_MS - 2_000 && spent <= WAIT_BUDGET_MS,
    `the check took ${spent} ms from its start`,
  );
});

// C4 · fails on: W3 (phrase checks wait too)
test('C4: a phrase check is judged as before and never waits', async () => {
  const judge = scriptedJudge((questions) =>
    Object.fromEntries(Object.keys(questions).map((id) => [id, { type: 'noul', noul: 0.01 }])),
  );
  const device = app(slowSave(6_000), { judge });
  const ledger = await ledgerOf(
    '1. Tap "qa-slow-primary"\n✓ The review screen is shown\n',
    device.deps,
  );
  assert.equal(ledger.verdict, 'FAIL');
  assert.equal(judge.requests.length, 1, 'one judgment, as on the base');
  assert.equal(rowsOf(ledger, 2).at(-1)?.implicitWaitMs, undefined);
  assert.ok(!seenOf(ledger).includes('allowance'), seenOf(ledger));
});

const promo = view([text('@promo', 'Try premium'), element('@notnow', 'Not now')]);

// C5 · fails on: W2 (the wait runs before recovery)
test('C5: recovery runs first: an interruption over the check is dismissed at once and the check passes', async () => {
  const welcome = view([text('@welcome', 'Welcome')]);
  const device = app((_, pressed) => (pressed.has('@notnow') ? welcome : promo));
  const ledger = await ledgerOf('✓ "Welcome"\n', device.deps);
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
  assert.deepEqual(device.actions, ['press @notnow']);
  // The decline's own row, the step's retry row, then its pass.
  const rows = rowsOf(ledger, 1);
  assert.deepEqual(
    rows.map((row) => row.outcome),
    ['pass', 'retry', 'pass'],
  );
  assert.equal(rows.at(-1)?.implicitWaitMs, undefined, 'the dismissed promo needed no wait');
  assert.ok(device.clock() < 5_000, `took ${device.clock()} ms`);
});

// C6 · fails on: base; W9 (wait only on a no-candidate finding, so not after a dismissal)
test('C6: after recovery dismissed an interruption, the retried check still waits for late text', async () => {
  const loading = view([text('@loading', 'Loading')]);
  const welcome = view([text('@welcome', 'Welcome')]);
  const device = app((t, pressed) => {
    const at = pressed.get('@notnow');
    if (at === undefined) return promo;
    return t < at + 6_000 ? loading : welcome;
  });
  const ledger = await ledgerOf('✓ "Welcome"\n', device.deps);
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
  assert.deepEqual(device.actions, ['press @notnow']);
  const pass = rowsOf(ledger, 1).at(-1)!;
  assert.equal(pass.outcome, 'pass');
  assert.ok(pass.implicitWaitMs !== undefined);
});

// C7 · fails on: base; W9 (wait only on a no-candidate finding, so not under a previous-plan-press veto)
test("C7: a check on the surface the plan's own Tap opened waits for its text without dismissing it", async () => {
  const sheetTitle = text('@sheet', 'Saving draft');
  const close = element('@close', 'Close');
  const device = app((t, pressed) => {
    const at = pressed.get('@save');
    if (at === undefined) return view([draftTitle, save]);
    return t < at + 6_000
      ? view([sheetTitle, close])
      : view([sheetTitle, text('@saved', 'Saved'), close]);
  });
  const ledger = await ledgerOf('1. Tap "qa-slow-primary"\n✓ "Saved"\n', device.deps);
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
  assert.deepEqual(device.actions, ['press @save'], 'Close is never pressed');
  assert.ok(rowsOf(ledger, 2).at(-1)?.implicitWaitMs !== undefined);
});

// C8 · fails on: W6 (a non-app front does not end the wait)
test('C8: a system dialog that comes in front during the wait ends it at once and is not answered', async () => {
  const alert = view(
    [
      text('@alert-title', 'Allow notifications?'),
      element('@deny', "Don't Allow"),
      element('@allow', 'Allow'),
    ],
    { front: 'dialog' },
  );
  const device = app((t, pressed) => {
    const at = pressed.get('@save');
    if (at === undefined) return view([draftTitle, save]);
    return t < at + 3_000 ? view([draftTitle, busySave]) : alert;
  });
  const ledger = await ledgerOf(PLAN, device.deps);
  assert.equal(ledger.verdict, 'FAIL');
  assert.deepEqual(device.actions, ['press @save'], 'nothing answers the dialog');
  const seen = seenOf(ledger);
  assert.ok(
    seen.includes(
      '\\"Review saved draft\\" is not satisfied on screen; the check stopped looking for it when a system dialog came in front',
    ),
    seen,
  );
  assert.ok(!seen.includes('allowance'), seen);
  const start = device.startOf(2)!;
  assert.ok(device.clock() - start < 6_000, `waited ${device.clock() - start} ms`);
});

// C9 · fails on: W7 (an incomplete read ends the walk)
test('C9: an incomplete read during the wait does not count and the wait goes on', async () => {
  const device = app(slowSave(6_000));
  const thrown = incompleteOnce(device);
  const ledger = await ledgerOf(PLAN, device.deps);
  assert.ok(thrown(), 'the fixture threw once during the wait');
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
  assert.deepEqual(device.actions, ['press @save']);
  // The incomplete read marks the run's capture unknown, as a Wait's incomplete read does.
  assert.equal(rowsOf(ledger, 2).at(-1)?.screenshot, undefined, 'later screenshots are withheld');
  assert.equal(ledger.videoPublication, 'unknown');
});

// C10 · fails on: W8 (every read error swallowed)
test('C10: a render error during the wait ends the step as a render error on the check read would', async () => {
  const device = app((t, pressed) => {
    const at = pressed.get('@save');
    if (at === undefined) return view([draftTitle, save]);
    return t < at + 3_000
      ? view([draftTitle, busySave])
      : view([draftTitle, busySave], { renderError: true });
  });
  const ledger = await ledgerOf(PLAN, device.deps);
  assert.equal(ledger.verdict, 'FAIL');
  assert.deepEqual(device.actions, ['press @save']);
  const seen = seenOf(ledger);
  assert.ok(seen.includes('the app is showing a React Native error screen'), seen);
  assert.ok(!seen.includes('allowance'), seen);
});

// C11 · fails on: W12 (an unsure literal check waits too)
test('C11: a literal check left unsure by unresolved text keeps CHECK_UNSURE and does not wait', async () => {
  const partial = view([draftTitle, busySave], { unresolvedText: ['Review saved draft'] });
  const device = app((t, pressed) => {
    const at = pressed.get('@save');
    if (at === undefined) return view([draftTitle, save]);
    return t < at + 2_000 ? partial : view([reviewTitle, proceed]);
  });
  const ledger = await ledgerOf(PLAN, device.deps);
  assert.equal(ledger.verdict, 'FAIL');
  assert.match(seenOf(ledger), /CHECK_UNSURE/);
  assert.equal(ledger.failure?.suggestion, OTHER_TEXT);
  assert.equal(rowsOf(ledger, 2).at(-1)?.implicitWaitMs, undefined);
});

// C12 · fails on: W4 (a recovery-disabled walk waits)
test('C12: a walk without recovery fails a missing literal at once, as before', async () => {
  const device = app(slowSave(6_000));
  const outcome = await walkBlock(blocks(PLAN)[0], device.deps, 0, [], undefined, undefined, {
    recover: false,
  });
  assert.equal(outcome.block.outcome, 'fail');
  assert.ok(!JSON.stringify(outcome.failure?.seen).includes('allowance'));
  assert.equal(outcome.rows.at(-1)?.implicitWaitMs, undefined);
});

const alertWith = (title: string): Screen =>
  view([text('@alert-title', title), element('@deny', "Don't Allow"), element('@allow', 'Allow')], {
    front: 'dialog',
  });

// C14 · fails on: W16 (no app-front gate)
test('C14: a dialog already in front on the check read, with a dialog step next, fails at once as before', async () => {
  const device = app((_, pressed) =>
    pressed.has('@save') ? alertWith('Allow notifications?') : view([draftTitle, save]),
  );
  const ledger = await ledgerOf(
    '1. Tap "qa-slow-primary"\n✓ "Review saved draft"\n2. Accept the dialog\n',
    device.deps,
  );
  assert.equal(ledger.verdict, 'FAIL');
  assert.equal(ledger.failure?.step, 2);
  assert.deepEqual(device.actions, ['press @save']);
  const seen = seenOf(ledger);
  assert.ok(!seen.includes('allowance') && !seen.includes('stopped looking'), seen);
  assert.equal(rowsOf(ledger, 2).at(-1)?.implicitWaitMs, undefined);
});

// C15 · fails on: W17 (the front is tested before the read is judged)
test('C15: a dialog that comes in front carrying the text passes, as on the check read', async () => {
  const device = app((t, pressed) => {
    const at = pressed.get('@save');
    if (at === undefined) return view([draftTitle, save]);
    return t < at + 3_000 ? view([draftTitle, busySave]) : alertWith('Review saved draft');
  });
  const ledger = await ledgerOf(PLAN, device.deps);
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
  assert.deepEqual(device.actions, ['press @save']);
});

const overlay: Screen = {
  ...view([
    element('@dismiss', 'Dismiss\n(ESC)', { testID: 'redbox-dismiss' }),
    text('@stack', 'Error at render'),
  ]),
  front: 'dev-redbox',
  devError: { variant: 'redbox', dismissRef: '@dismiss' },
};

// C16 · fails on: W8 (every read error swallowed)
test('C16: a development error overlay during the wait goes to its own dismissal and the check passes', async () => {
  const device = app((t, pressed) => {
    const at = pressed.get('@save');
    if (at === undefined) return view([draftTitle, save]);
    if (pressed.has('@dismiss')) return view([reviewTitle, proceed]);
    return t < at + 3_000 ? view([draftTitle, busySave]) : overlay;
  });
  const ledger = await ledgerOf(PLAN, device.deps);
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
  assert.deepEqual(device.actions, ['press @save', 'press @dismiss']);
  assert.ok(rowsOf(ledger, 2).some((row) => row.retryCause === 'DEV_REDBOX'));
});

// C17 · fails on: W18 (the late pass drops the label note)
test('C17: a late pass on an accessibility label carries the label note', async () => {
  const device = app((t, pressed) => {
    const at = pressed.get('@save');
    if (at === undefined) return view([draftTitle, save]);
    return t < at + 6_000
      ? view([draftTitle, busySave])
      : view([draftTitle, proceed], { labelText: ['Review saved draft'] });
  });
  const ledger = await ledgerOf(PLAN, device.deps);
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
  const row = rowsOf(ledger, 2).at(-1)!;
  assert.equal(row.reason, 'matched an accessibility label');
  assert.ok(row.implicitWaitMs !== undefined);
});

// C18 · fails on: base (no read after recovery used up the allowance)
test('C18: when the check read and recovery used up the allowance, one more read still decides', async () => {
  const device = app(slowSave(60_000), { readMs: 8_000 });
  const ledger = await ledgerOf(PLAN, device.deps);
  assert.equal(ledger.verdict, 'FAIL');
  assert.ok(seenOf(ledger).includes(ONE_MORE_READ), seenOf(ledger));
  // The check's read, recovery's read, a pause and one read.
  assert.equal(device.clock() - device.startOf(2)!, 8_000 + 8_000 + 500 + 8_000);
});

// C19 · fails on: W20 (an incomplete last read ends as not found)
test('C19: a wait whose last read stays incomplete refuses as an incomplete snapshot', async () => {
  const device = app(slowSave(60_000));
  const inner = device.deps.captureScreen;
  let recoveryRead = false;
  device.deps.captureScreen = async (options) => {
    const screen = await inner(options);
    if (device.actions.length === 1 && options?.platformPresence) recoveryRead = true;
    else if (recoveryRead) throw new NativeSnapshotIncomplete(3, ['timeout']);
    return screen;
  };
  const result = await runPlan(blocks(PLAN), device.deps);
  assert.equal(result.verdict, 'REFUSED', JSON.stringify(result));
  assert.equal('code' in result && result.code, 'NATIVE_SNAPSHOT_INCOMPLETE');
  assert.deepEqual(device.actions, ['press @save']);
});

// C20 · fails on: W21 (a cut read rethrown when nothing was read); W27 (every cut read rethrown)
test('C20: a wait whose only read is cut by the allowance says so and keeps the first screenshot', async () => {
  let slow = false;
  const device = app(slowSave(60_000));
  const inner = device.deps.captureScreen;
  device.deps.captureScreen = async (options) => {
    if (slow) await device.deps.sleep(20_000);
    const screen = await inner(options);
    if (device.actions.length === 1 && options?.platformPresence) slow = true;
    return screen;
  };
  const ledger = await ledgerOf(PLAN, device.deps);
  assert.equal(ledger.verdict, 'FAIL');
  const seen = seenOf(ledger);
  assert.ok(
    seen.includes(
      `; the check's next read of the screen did not finish within its ${WAIT_BUDGET_MS / 1000} s allowance`,
    ),
    seen,
  );
  assert.ok(!seen.includes('ITEM_DEADLINE_EXCEEDED') && !seen.includes('did not find it'), seen);
  assert.equal(ledger.failure?.kind, 'step');
  const checkShots = device.shots.slice(device.shots.indexOf(rowsOf(ledger, 1)[0].screenshot!) + 1);
  assert.equal(checkShots.length, 1, 'no screenshot after a read the allowance cut');
  assert.equal(ledger.failure?.screenshot, checkShots[0]);
});

// C21 · fails on: W15 (the allowance counts from the step's first start)
test('C21: a slow recovery that acted gives the retried check its own allowance', async () => {
  const loading = view([text('@loading', 'Loading')]);
  const welcome = view([text('@welcome', 'Welcome')]);
  const device = app((t, pressed) => {
    const at = pressed.get('@notnow');
    if (at === undefined) return promo;
    return t < at + 6_000 ? loading : welcome;
  });
  const press = device.deps.press;
  device.deps.press = async (ref, context) => {
    await device.deps.sleep(16_000);
    return press(ref, context);
  };
  const ledger = await ledgerOf('✓ "Welcome"\n', device.deps);
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
  assert.deepEqual(device.actions, ['press @notnow']);
  assert.ok(rowsOf(ledger, 1).at(-1)?.implicitWaitMs !== undefined);
});

// C22 · fails on: W24 (an admitted read does not clear an earlier incomplete one)
test('C22: an early incomplete read followed by complete reads ends as not found, not as a refusal', async () => {
  const device = app(slowSave(60_000));
  const thrown = incompleteOnce(device);
  const ledger = await ledgerOf(PLAN, device.deps);
  assert.ok(thrown());
  assert.equal(ledger.verdict, 'FAIL', JSON.stringify(ledger));
  assert.ok(seenOf(ledger).includes(ALLOWANCE), seenOf(ledger));
});

// C23 · fails on: W25 (a cut read clears an earlier incomplete one)
test('C23: an incomplete read and then a read the allowance cut refuse as an incomplete snapshot, as a Wait does', async () => {
  let stage = 0;
  const device = app(slowSave(60_000));
  const inner = device.deps.captureScreen;
  device.deps.captureScreen = async (options) => {
    if (stage === 2) await device.deps.sleep(20_000);
    const screen = await inner(options);
    if (stage === 0 && device.actions.length === 1 && options?.platformPresence) stage = 1;
    else if (stage === 1) {
      stage = 2;
      throw new NativeSnapshotIncomplete(3, ['timeout']);
    }
    return screen;
  };
  const result = await runPlan(blocks(PLAN), device.deps);
  assert.equal(result.verdict, 'REFUSED', JSON.stringify(result));
  assert.equal('code' in result && result.code, 'NATIVE_SNAPSHOT_INCOMPLETE');
});

// C24 · fails on: W23 (a read is started with less time left than a read takes)
test('C24: on a slow host the wait starts no read it cannot finish and ends within its allowance', async () => {
  const device = app(slowSave(60_000), { readMs: 4_000 });
  const ledger = await ledgerOf(PLAN, device.deps);
  assert.equal(ledger.verdict, 'FAIL');
  assert.ok(seenOf(ledger).includes(ALLOWANCE), seenOf(ledger));
  assert.equal(ledger.failure?.kind, 'step');
  const spent = device.clock() - device.startOf(2)!;
  assert.ok(spent <= WAIT_BUDGET_MS, `the check took ${spent} ms from its start`);
});

// C25 · fails on: W23; base (no read when less than one is left)
test('C25: when less than one read is left after recovery, the wait takes exactly one more read', async () => {
  const device = app(slowSave(60_000), { readMs: 6_000 });
  const ledger = await ledgerOf(PLAN, device.deps);
  assert.equal(ledger.verdict, 'FAIL');
  assert.ok(seenOf(ledger).includes(ONE_MORE_READ), seenOf(ledger));
  assert.equal(device.clock() - device.startOf(2)!, 6_000 + 6_000 + 500 + 6_000);
});

// C26 · fails on: W26 (a new screenshot after a cut read)
test('C26: reads that showed no text and then a read the allowance cut end as not found, with no screenshot after the cut read', async () => {
  let reads = 0;
  const device = app(slowSave(60_000));
  const inner = device.deps.captureScreen;
  let recoveryRead = false;
  device.deps.captureScreen = async (options) => {
    if (recoveryRead && ++reads === 4) await device.deps.sleep(20_000);
    const screen = await inner(options);
    if (device.actions.length === 1 && options?.platformPresence) recoveryRead = true;
    return screen;
  };
  const ledger = await ledgerOf(PLAN, device.deps);
  assert.equal(ledger.verdict, 'FAIL');
  assert.ok(seenOf(ledger).includes(ALLOWANCE), seenOf(ledger));
  const checkShots = device.shots.slice(device.shots.indexOf(rowsOf(ledger, 1)[0].screenshot!) + 1);
  assert.equal(checkShots.length, 1, 'no screenshot after a read the allowance cut');
});

// C27 · fails on: W28 (an unsure last read ends as not found)
test('C27: a wait whose last read stays uncertain ends CHECK_UNSURE, not as a step failure', async () => {
  const device = app((t, pressed) => {
    const at = pressed.get('@save');
    if (at === undefined) return view([draftTitle, save]);
    return t < at + 2_000
      ? view([draftTitle, busySave])
      : view([draftTitle, busySave], { unresolvedText: ['Review saved draft'] });
  });
  const ledger = await ledgerOf(PLAN, device.deps);
  assert.equal(ledger.verdict, 'FAIL');
  const seen = seenOf(ledger);
  assert.match(seen, /CHECK_UNSURE/);
  assert.equal(ledger.failure?.suggestion, OTHER_TEXT);
  assert.ok(!seen.includes('allowance'), seen);
  assert.notEqual(ledger.failure?.kind, 'step');
});

// C28 · fails on: W29 (the failure text keeps the check's first read)
test('C28: when recovery records nothing, the failure text shows the newest read, as its screenshot does', async () => {
  const device = app(
    (t, pressed) => {
      const at = pressed.get('@save');
      if (at === undefined) return view([draftTitle, save]);
      return t < at + 3_000
        ? view([draftTitle, busySave])
        : view([draftTitle, busySave, text('@still', 'Still saving')]);
    },
    { presenceUnavailable: true },
  );
  const inner = device.deps.captureScreen;
  device.deps.captureScreen = async (options) => {
    const screen = await inner(options);
    // No platform presence on this device: recovery's presence read is incomplete.
    return options?.platformPresence
      ? { ...screen, coverage: { native: 'partial', react: 'complete' } }
      : screen;
  };
  const ledger = await ledgerOf(PLAN, device.deps);
  assert.equal(ledger.verdict, 'FAIL');
  const seen = seenOf(ledger);
  assert.ok(seen.includes("recovery could not read the screen's presence evidence"), seen);
  assert.ok(seen.includes(ALLOWANCE), seen);
  assert.ok(seen.includes('Still saving'), seen);
  assert.equal(rowsOf(ledger, 2).at(-1)?.interruption, undefined, 'recovery recorded nothing');
});

// C29 · fails on: no allowance check after the pause (IR-3)
test('C29: a pause the host stretches leaves too little time, so the wait starts no read after it', async () => {
  const device = app(slowSave(60_000));
  const exact = device.deps.sleep;
  let stretchedAt: number | undefined;
  device.deps.sleep = async (ms) => {
    const start = device.startOf(2);
    if (
      stretchedAt === undefined &&
      start !== undefined &&
      device.clock() + ms > start + WAIT_BUDGET_MS - 1_000
    ) {
      await exact(ms + 450);
      stretchedAt = device.clock();
      return;
    }
    await exact(ms);
  };
  const reads: number[] = [];
  const inner = device.deps.captureScreen;
  device.deps.captureScreen = async (options) => {
    reads.push(device.clock());
    return inner(options);
  };
  const ledger = await ledgerOf(PLAN, device.deps);
  assert.equal(ledger.verdict, 'FAIL');
  assert.ok(seenOf(ledger).includes(ALLOWANCE), seenOf(ledger));
  assert.ok(stretchedAt !== undefined, 'the host stretched a pause during the wait');
  assert.deepEqual(
    reads.filter((t) => t >= stretchedAt!),
    [],
    'no read is started after the stretched pause',
  );
  assert.ok(device.clock() - device.startOf(2)! <= WAIT_BUDGET_MS);
});

// Intent for C30 to C39: a literal check fails or passes on an ordinary read taken after recovery's, whether or
// not recovery's read finished, and never on recovery's own read. The two screens are saved iOS reads of the
// Test App; the durations are the ones measured on its 215-element Tasks screen.
const ORDINARY_MS = 413;
const RECOVERY_MS = 15_200;
const RECOVERY_CUT_MS = 22_002;
const LATE_TEXT = 'Delta plan, 48 EUR';
// The heading of the second screen; the first screen's recovery read holds it in a view hidden from accessibility.
const HIDDEN_THEN_SHOWN = 'Hidden children card';
const withoutText = hiddenCard('g5-obs25-ordinary');
const withText = hiddenCard('p1-obs21-ordinary');
// The same two screens as recovery reads them, with presence.
const recoveryWithoutText = hiddenCard('g5-obs27-presence');
const recoveryWithText = hiddenCard('p1-obs22-presence');

function largeScreen(
  render: (t: number, recovery: boolean) => Screen,
  recovery: { ms: number; error?: Error },
  extra: Partial<WalkerDeps> = {},
) {
  const reads: string[] = [];
  let time = 0;
  const device = app(() => withoutText, {
    platform: 'ios',
    now: () => time,
    sleep: async (ms) => {
      time += ms;
    },
    captureScreen: async (options) => {
      const presence = options?.platformPresence === true;
      reads.push(presence ? 'recovery' : 'ordinary');
      time += presence ? recovery.ms : ORDINARY_MS;
      if (presence && recovery.error) throw recovery.error;
      return render(time, presence);
    },
    ...extra,
  });
  return { ...device, reads, clock: () => time };
}

const cutRecovery = () => ({
  ms: RECOVERY_CUT_MS,
  error: new NativeSnapshotIncomplete(248, ['read=presence', 'retry-deadline'], 2, RECOVERY_CUT_MS),
});

// C30 · fails on: base (FAIL without a second look)
test('C30: text that appears while a slow recovery reads a large screen passes on the next ordinary read', async () => {
  const device = largeScreen(
    (t, recovery) => (recovery ? recoveryWithoutText : t < 1_500 ? withoutText : withText),
    { ms: RECOVERY_MS },
  );
  const ledger = await ledgerOf(`✓ "${LATE_TEXT}"\n`, device.deps);
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
  assert.deepEqual(device.reads, ['ordinary', 'recovery', 'ordinary']);
  assert.deepEqual(device.actions, []);
});

// C31 · fails on: a check that accepts the text from recovery's own read
test("C31: text only recovery's own read showed does not pass the check", async () => {
  const device = largeScreen((_, recovery) => (recovery ? recoveryWithText : withoutText), {
    ms: RECOVERY_MS,
  });
  const ledger = await ledgerOf(`✓ "${LATE_TEXT}"\n`, device.deps);
  assert.equal(ledger.verdict, 'FAIL');
  assert.deepEqual(device.reads, ['ordinary', 'recovery', 'ordinary']);
  assert.ok(seenOf(ledger).includes(ONE_MORE_READ), seenOf(ledger));
});

for (const platform of ['ios', 'android'] as const) {
  const extra = { platform, presenceUnavailable: platform === 'android' };

  // C32 · fails on: base (REFUSED NATIVE_SNAPSHOT_INCOMPLETE)
  test(`C32: missing text keeps the check's own failure when recovery's read cannot finish (${platform})`, async () => {
    const device = largeScreen(() => withoutText, cutRecovery(), extra);
    const ledger = await ledgerOf('✓ "No such heading"\n', device.deps);
    assert.equal(ledger.verdict, 'FAIL', JSON.stringify(ledger));
    assert.equal(ledger.failure?.kind, 'step');
    const seen = seenOf(ledger);
    assert.ok(
      seen.includes(`\\"No such heading\\" is not satisfied on screen${ONE_MORE_READ}`),
      seen,
    );
    assert.ok(seen.includes(RECOVERY_UNREAD), seen);
    assert.deepEqual(device.reads, ['ordinary', 'recovery', 'ordinary']);
    assert.deepEqual(device.actions, []);
    assert.equal(ledger.videoPublication, 'unknown');
  });

  // C33 · fails on: base (REFUSED); keeping the failure without a fresh read (FAIL)
  test(`C33: text that appears while recovery's read cannot finish passes on the next ordinary read (${platform})`, async () => {
    const device = largeScreen((t) => (t < 4_000 ? withoutText : withText), cutRecovery(), extra);
    const ledger = await ledgerOf(`✓ "${LATE_TEXT}"\n`, device.deps);
    assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
    assert.deepEqual(device.reads, ['ordinary', 'recovery', 'ordinary']);
  });
}

// C34 · fails on: a failure decided on the read from before recovery
test('C34: when neither recovery nor the read after it finishes, the check refuses instead of failing the app', async () => {
  const device = largeScreen(() => withoutText, cutRecovery());
  const inner = device.deps.captureScreen;
  device.deps.captureScreen = async (options) => {
    if (device.reads.length === 2) await device.deps.sleep(20_000);
    return inner(options);
  };
  const result = await runPlan(blocks(`✓ "${LATE_TEXT}"\n`), device.deps);
  assert.equal(result.verdict, 'REFUSED', JSON.stringify(result));
  assert.equal('code' in result && result.code, 'NATIVE_SNAPSHOT_INCOMPLETE');
});

// C35 · fails on: one attempt instead of one completed read
test('C35: an incomplete first read after recovery is read again before the check decides', async () => {
  const device = largeScreen((t) => (t < 4_000 ? withoutText : withText), cutRecovery());
  const inner = device.deps.captureScreen;
  device.deps.captureScreen = async (options) => {
    const screen = await inner(options);
    if (device.reads.length === 3) throw new NativeSnapshotIncomplete(248, ['timeout']);
    return screen;
  };
  const ledger = await ledgerOf(`✓ "${LATE_TEXT}"\n`, device.deps);
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
  assert.deepEqual(device.reads, ['ordinary', 'recovery', 'ordinary', 'ordinary']);
});

// C36 · fails on: an unsure check, which takes no later read, ending on its first one
test("C36: a check its first read left unsure still refuses when recovery's read cannot finish", async () => {
  const device = largeScreen(
    () => ({ ...withoutText, unresolvedText: [LATE_TEXT] }),
    cutRecovery(),
  );
  const result = await runPlan(blocks(`✓ "${LATE_TEXT}"\n`), device.deps);
  assert.equal(result.verdict, 'REFUSED', JSON.stringify(result));
  assert.equal('code' in result && result.code, 'NATIVE_SNAPSHOT_INCOMPLETE');
});

// C37 · fails on: base (SCREEN_EVIDENCE_INCOMPLETE ends the check on iOS)
test('C37: an iOS recovery read that finishes without presence evidence leaves the check its own failure', async () => {
  const device = largeScreen(() => withoutText, { ms: RECOVERY_MS });
  const ledger = await ledgerOf('✓ "No such heading"\n', device.deps);
  assert.equal(ledger.verdict, 'FAIL');
  assert.equal(ledger.failure?.kind, 'step');
  const seen = seenOf(ledger);
  assert.ok(seen.includes(ONE_MORE_READ), seen);
  assert.ok(seen.includes("recovery could not read the screen's presence evidence"), seen);
  assert.deepEqual(device.reads, ['ordinary', 'recovery', 'ordinary']);
});

// C38 · fails on: base; a hidden copy in recovery's read ending the check (FAIL)
test("C38: text recovery's read found only in a hidden view passes when the next ordinary read shows it", async () => {
  const device = largeScreen(
    (t, recovery) => (recovery ? recoveryWithoutText : t < RECOVERY_MS ? withoutText : withText),
    { ms: RECOVERY_MS },
  );
  const ledger = await ledgerOf(`✓ "${HIDDEN_THEN_SHOWN}"\n`, device.deps);
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
  assert.deepEqual(device.reads, ['ordinary', 'recovery', 'ordinary']);
});

// C39 · fails on: base; a definite failure decided on the read from before a slow recovery
test('C39: a cut read after a slow recovery leaves the check unsure, not failed on the old read', async () => {
  const device = largeScreen((_, recovery) => (recovery ? recoveryWithText : withoutText), {
    ms: RECOVERY_MS,
  });
  const inner = device.deps.captureScreen;
  device.deps.captureScreen = async (options) => {
    if (device.reads.length === 2) await device.deps.sleep(20_000);
    return inner(options);
  };
  const ledger = await ledgerOf(`✓ "${LATE_TEXT}"\n`, device.deps);
  assert.equal(ledger.verdict, 'FAIL');
  assert.match(
    seenOf(ledger),
    /CHECK_UNSURE: the check's read of the screen after recovery did not finish/,
  );
  assert.equal(
    ledger.failure?.suggestion,
    'Re-run once; if it repeats, report the failure with the run id.',
  );
  assert.notEqual(ledger.failure?.kind, 'step');
});
