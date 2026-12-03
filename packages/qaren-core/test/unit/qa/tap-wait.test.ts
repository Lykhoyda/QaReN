import '../../helpers/private-tmp.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parsePlan } from '../../../dist/qa/plan.js';
import type { Block } from '../../../dist/qa/plan.js';
import {
  join as joinScreen,
  type Element,
  type NativeNode,
  type Screen,
} from '../../../dist/qa/screen.js';
import type { Ledger } from '../../../dist/qa/ledger.js';
import {
  WAIT_BUDGET_MS,
  runPlan,
  walkBlock,
  type BlockStore,
  type WalkSequence,
  type WalkerDeps,
} from '../../../dist/qa/walker.js';
import { NativeSnapshotIncomplete } from '../../../dist/qa/private-input.js';
import { element, scriptedJudge } from './judgment-fixtures.ts';

function blocks(markdown: string): Block[] {
  const parsed = parsePlan(markdown);
  assert.ok(parsed.blocks, JSON.stringify(parsed.refused));
  return parsed.blocks;
}

const view = (elements: Element[], front: Screen['front'] = 'app'): Screen => ({
  front,
  elements,
  visibleText: elements.map((e) => e.label ?? ''),
  coverage: { native: 'complete', react: 'complete' },
});

type Render = (t: number, actions: string[], at: (action: string) => number | undefined) => Screen;

interface App {
  deps: WalkerDeps;
  actions: string[];
  captures: () => number;
  clock: () => number;
  // When each plan line's first attempt started.
  started: Map<number, number>;
  // Every capture that carried a budget: when it began and the budget it was given.
  budgeted: { at: number; budgetMs: number }[];
}

// A device whose screen is a function of the clock and of what was sent; a capture costs 100 ms and only a
// capture or a sleep advances time. Every stub authorizes first, as the real handlers do.
function app(render: Render, extra: Partial<WalkerDeps> = {}): App {
  const actions: string[] = [];
  const times = new Map<string, number>();
  const started = new Map<number, number>();
  const budgeted: { at: number; budgetMs: number }[] = [];
  let time = 0;
  let captures = 0;
  const did = (action: string, context?: { authorize(): void }) => {
    context?.authorize();
    actions.push(action);
    if (!times.has(action)) times.set(action, time);
  };
  const deps: WalkerDeps = {
    judge: scriptedJudge(() => assert.fail('a literal plan must never ask Jev')),
    async captureScreen(options) {
      captures += 1;
      if (options?.budgetMs !== undefined && !options.pressGuardRead)
        budgeted.push({ at: time, budgetMs: options.budgetMs });
      time += 100;
      return render(time, actions, (action) => times.get(action));
    },
    async press(ref, context) {
      did(`press ${ref}`, context);
      return { ok: true, proven: false };
    },
    async fill(ref, text, context) {
      did(`fill ${ref} ${text}`, context);
      return { ok: true, proven: true };
    },
    async scroll(direction, context) {
      did(`scroll ${direction}`, context);
      return { ok: true, proven: false };
    },
    async back(context) {
      did('back', context);
      return { ok: true, proven: false };
    },
    async dialog(action, context) {
      did(`dialog ${action}`, context);
      return { ok: true, proven: true };
    },
    async hideDevMenu() {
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
    start: (step) => {
      if (!started.has(step.line)) started.set(step.line, step.t);
    },
    ...extra,
  };
  return { deps, actions, captures: () => captures, clock: () => time, started, budgeted };
}

const title = element('@title', 'Save draft', { kind: 'text', testID: 'draft-title' });
const save = element('@save', 'Save', { testID: 'save' });
// A model of a busy Save: its testID (a synthetic one, not the Test App's) stays the same across the
// transition and it is disabled; hittable false is the stub's assumption and no row depends on it.
const busySave = element('@save', 'Save', { testID: 'save', disabled: true, hittable: false });
const review = element('@review', 'Review saved draft', { kind: 'text', testID: 'review-title' });
const next = element('@continue', 'Continue', { testID: 'continue' });
const done = element('@done', 'Done', { kind: 'text', testID: 'done-title' });
// Synthetic: the Test App's screens have no such inputs. Email stands for a field on the screen a Tap opens,
// Note for a field that is there before and after the Tap.
const email = element('@email', 'Email', { kind: 'input', testID: 'email' });
const note = element('@note', 'Note', { kind: 'input', testID: 'note' });

// Save turns busy at once; Review, with Continue and the Email field, replaces Draft `delay` ms after the press.
const slowSave =
  (delay: number): Render =>
  (t, actions, at) => {
    if (actions.includes('press @continue')) return view([done]);
    const saved = at('press @save');
    if (saved === undefined) return view([title, save, note]);
    return t >= saved + delay ? view([review, next, email]) : view([title, busySave, note]);
  };

const ledgerOf = async (markdown: string, deps: WalkerDeps): Promise<Ledger> =>
  (await runPlan(blocks(markdown), deps)) as Ledger;

const TAPS = '1. Tap "Save"\n2. Tap "Continue"\n';
const CLAUSE = /; the step did not find it within its 15 s allowance after the Tap at line (\d+)/;

test('a Tap after a passed Tap waits for a target that lands late, then presses it once', async () => {
  const device = app(slowSave(10_000));
  const ledger = await ledgerOf(TAPS, device.deps);
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
  assert.deepEqual(device.actions, ['press @save', 'press @continue']);
  const saved = ledger.steps.find((row) => row.line === 1 && row.outcome === 'pass')!;
  assert.equal(saved.implicitWaitMs, undefined);
  const pressed = ledger.steps.find((row) => row.line === 2 && row.outcome === 'pass')!;
  assert.ok(
    pressed.implicitWaitMs! >= 8_000 && pressed.implicitWaitMs! <= 11_000,
    `implicitWaitMs ${pressed.implicitWaitMs}`,
  );
  assert.equal(ledger.steps.filter((row) => row.line === 2).length, 1, 'the wait adds no row');
});

test('a target already present after a Tap adds no wait, capture or pause', async () => {
  const device = app(slowSave(0));
  const ledger = await ledgerOf(TAPS, device.deps);
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
  assert.deepEqual(device.actions, ['press @save', 'press @continue']);
  assert.ok(ledger.steps.every((row) => row.implicitWaitMs === undefined));
  // The same counts as the build without the wait: nothing is read or slept for an allowance left unused.
  assert.equal(device.captures(), 4);
  assert.equal(device.clock(), 400);
});

test('a target that never appears after a Tap fails at the end of the allowance, naming it and the Tap', async () => {
  const device = app(slowSave(Infinity));
  const ledger = await ledgerOf(TAPS, device.deps);
  assert.equal(ledger.verdict, 'FAIL');
  const failure = ledger.failure!;
  assert.equal(failure.step, 2);
  assert.match(
    failure.seen,
    /^TARGET_NOT_FOUND: no eligible element labelled or identified "Continue" is on screen; the step did not find it within its 15 s allowance after the Tap at line 1; last observed on screen: /,
  );
  // The ordinary absent-target advice stays: a missing plan step is still the likeliest cause.
  assert.match(failure.suggestion!, /inserting the missing step before line 2$/);
  assert.equal(failure.subreason, 'absent');
  assert.ok(failure.screen);
  // The app was in front on the reported read and on the newest capture: a definite step failure.
  assert.equal(failure.kind, 'step');
  assert.deepEqual(device.actions, ['press @save']);
  const row = ledger.steps[ledger.steps.length - 1];
  assert.equal(row.outcome, 'fail');
  assert.ok(row.implicitWaitMs! > 13_000 && row.implicitWaitMs! <= WAIT_BUDGET_MS);
  // Recovery found nothing to dismiss (`no-candidate`, which the base keeps on this row): the wait opened, and
  // that record of the read before it went when it did.
  assert.equal(row.interruption, undefined);
  // The whole allowance was used, counted from the step's start, and no capture was given time past it.
  const began = device.started.get(2)!;
  assert.ok(device.budgeted.length > 20, `polls ${device.budgeted.length}`);
  for (const { at, budgetMs } of device.budgeted)
    assert.ok(at + budgetMs <= began + WAIT_BUDGET_MS, `a capture budget ran to ${at + budgetMs}`);
  const waited = device.clock() - began;
  assert.ok(waited >= WAIT_BUDGET_MS - 600 && waited <= WAIT_BUDGET_MS + 600, `waited ${waited}`);
});

// The delays count from the Save press; the step starts 100 ms later (one readback), so 14 s lands inside its
// 15 s and 16 s outside. The row above asserts the deadline against the step's own start.
test('the allowance ends 15 s after the step started: a target just inside it is pressed, one just outside is not', async () => {
  const inside = app(slowSave(14_000));
  const passed = await ledgerOf(TAPS, inside.deps);
  assert.equal(passed.verdict, 'PASS', JSON.stringify(passed.failure));
  assert.deepEqual(inside.actions, ['press @save', 'press @continue']);

  const outside = app(slowSave(16_000));
  const failed = await ledgerOf(TAPS, outside.deps);
  assert.equal(failed.verdict, 'FAIL');
  assert.match(failed.failure!.seen, CLAUSE);
  assert.deepEqual(outside.actions, ['press @save']);
});

test('a Fill after a passed Tap takes no allowance: its absent field keeps the immediate miss', async () => {
  const device = app(slowSave(6_000));
  const ledger = await ledgerOf('1. Tap "Save"\n2. Fill "Email" with "Ada"\n', device.deps);
  assert.equal(ledger.verdict, 'FAIL');
  assert.equal(ledger.failure!.step, 2);
  assert.match(ledger.failure!.seen, /^TARGET_NOT_FOUND: /);
  assert.doesNotMatch(ledger.failure!.seen, CLAUSE);
  assert.ok(ledger.steps.every((row) => row.implicitWaitMs === undefined));
  assert.deepEqual(device.actions, ['press @save']);
  assert.ok(device.clock() < 5_000, `ended at ${device.clock()}`);
});

test('the allowance survives a Wait and a check, and the next Tap spends it', async () => {
  const device = app(slowSave(10_000));
  const ledger = await ledgerOf(
    '1. Tap "Save"\n2. Wait for "Save draft"\n✓ "Save draft"\n3. Tap "Continue"\n',
    device.deps,
  );
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
  assert.deepEqual(device.actions, ['press @save', 'press @continue']);
  // The check is plan line 3, so the Tap is line 4.
  assert.ok(ledger.steps.find((row) => row.line === 4 && row.outcome === 'pass')!.implicitWaitMs);
});

test('a Fill between leaves the allowance to the next Tap; a Fill arms none', async () => {
  // Note is on screen all along, so the Fill passes on the busy screen; Continue lands 10 s after Save.
  const between = app(slowSave(10_000));
  const waited = await ledgerOf(
    '1. Tap "Save"\n2. Fill "Note" with "x"\n3. Tap "Continue"\n',
    between.deps,
  );
  assert.equal(waited.verdict, 'PASS', JSON.stringify(waited.failure));
  assert.deepEqual(between.actions, ['press @save', 'fill @note x', 'press @continue']);
  assert.equal(waited.steps.find((row) => row.line === 2)!.implicitWaitMs, undefined);
  assert.ok(waited.steps.find((row) => row.line === 3 && row.outcome === 'pass')!.implicitWaitMs);

  // No Tap has passed: the Fill took the launch allowance, and a Fill arms nothing for the Tap after it.
  const first = app(() => view([title, note]));
  const missed = await ledgerOf('1. Fill "Note" with "x"\n2. Tap "Continue"\n', first.deps);
  assert.equal(missed.verdict, 'FAIL');
  assert.equal(missed.failure!.step, 2);
  assert.match(missed.failure!.seen, /^TARGET_NOT_FOUND: /);
  assert.doesNotMatch(missed.failure!.seen, CLAUSE);
  assert.ok(missed.steps.every((row) => row.implicitWaitMs === undefined));
  assert.ok(first.clock() < 5_000, `ended at ${first.clock()}`);
});

test('after a Tap only an absent target polls: disabled and ambiguous misses keep their class', async () => {
  const cases: [string, Element[], RegExp][] = [
    [
      'disabled',
      [review, element('@continue', 'Continue', { disabled: true, hittable: false })],
      /^TARGET_NOT_FOUND: /,
    ],
    ['ambiguous', [review, next, element('@continue2', 'Continue')], /^TARGET_AMBIGUOUS: /],
  ];
  for (const [name, elements, code] of cases) {
    const device = app((_t, actions) =>
      actions.includes('press @save') ? view(elements) : view([title, save]),
    );
    const ledger = await ledgerOf(TAPS, device.deps);
    assert.equal(ledger.verdict, 'FAIL', name);
    assert.match(ledger.failure!.seen, code, name);
    assert.doesNotMatch(ledger.failure!.seen, CLAUSE, name);
    assert.ok(
      ledger.steps.every((row) => row.implicitWaitMs === undefined),
      `${name} must not poll`,
    );
    assert.ok(device.clock() < 5_000, `${name} ended at ${device.clock()}`);
  }
});

// The late-press window and this wait are separate bounds, in sequence: 4 s for the Tap, then 15 s for the step.
test('a Tap that passes late on a target that stays leaves the next step nothing to wait for', async () => {
  // Save shows no effect at its first readback; Review lands 2 s after the press, inside the late-press window.
  const device = app((t, actions, at) => {
    if (actions.includes('press @continue')) return view([done]);
    const saved = at('press @save');
    return saved !== undefined && t >= saved + 2_000 ? view([review, next]) : view([title, save]);
  });
  // The late-press window proves a next Tap by its testID only.
  const ledger = await ledgerOf('1. Tap "save"\n2. Tap "continue"\n', device.deps);
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
  assert.deepEqual(device.actions, ['press @save', 'press @continue']);
  assert.equal(
    ledger.steps.find((row) => row.line === 1 && row.outcome === 'pass')!.reason,
    'The planned transition appeared after the first readback.',
  );
  assert.ok(ledger.steps.every((row) => row.implicitWaitMs === undefined));
});

test('a Tap that passes late on a check still arms the wait for the Tap after that check', async () => {
  // The window proves the check's text 2 s after the press; the button of the same screen lands 6 s later.
  const device = app((t, actions, at) => {
    if (actions.includes('press @continue')) return view([done]);
    const saved = at('press @save');
    if (saved === undefined || t < saved + 2_000) return view([title, save]);
    return t >= saved + 8_000 ? view([review, next]) : view([review]);
  });
  const ledger = await ledgerOf(
    '1. Tap "save"\n✓ "Review saved draft"\n2. Tap "Continue"\n',
    device.deps,
  );
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
  assert.deepEqual(device.actions, ['press @save', 'press @continue']);
  assert.equal(
    ledger.steps.find((row) => row.line === 1 && row.outcome === 'pass')!.reason,
    'The planned transition appeared after the first readback.',
  );
  const pressed = ledger.steps.find((row) => row.line === 3 && row.outcome === 'pass')!;
  assert.ok(pressed.implicitWaitMs! >= 3_000, `implicitWaitMs ${pressed.implicitWaitMs}`);
});

const alert = (elements: Element[]): Screen => view(elements, 'dialog');
const SURFACE =
  /; another surface was in front of the app while the step waited for it after the Tap at line 1/;

test('a system dialog that comes in front during the wait ends it: nothing is sent to the dialog or dismissed', async () => {
  // The dialog carries a button with the planned label beside its own Cancel.
  const prompt = alert([
    element('@prompt', 'Allow?', { kind: 'text' }),
    element('@cancel', 'Cancel'),
    element('@alert', 'Continue'),
  ]);
  let pollSawDialog = false;
  const device = app((t, actions, at) => {
    const saved = at('press @save');
    if (saved === undefined) return view([title, save]);
    return t >= saved + 3_000 ? prompt : view([title, busySave]);
  });
  const render = device.deps.captureScreen;
  device.deps.captureScreen = async (options) => {
    const screen = await render(options);
    if (options?.budgetMs !== undefined && screen.front === 'dialog') pollSawDialog = true;
    return screen;
  };
  const ledger = await ledgerOf(TAPS, device.deps);
  assert.equal(pollSawDialog, true, 'the dialog arrived on a poll read');
  assert.equal(ledger.verdict, 'FAIL');
  assert.match(ledger.failure!.seen, /^TARGET_NOT_FOUND: /);
  assert.match(ledger.failure!.seen, SURFACE);
  assert.doesNotMatch(ledger.failure!.seen, CLAUSE);
  assert.deepEqual(device.actions, ['press @save']);
  // The dialog was admitted as a read, so it is the screen the failure shows, and with a dialog in front the
  // failure is not marked a definite step failure.
  assert.equal(ledger.failure!.screen?.front, 'dialog');
  assert.equal(ledger.failure!.kind, undefined);
  // The wait ended when the dialog was read, not at the end of the allowance.
  assert.ok(device.clock() - device.started.get(2)! < 6_000, `ended at ${device.clock()}`);
  assert.ok(ledger.steps[ledger.steps.length - 1].implicitWaitMs! > 1_000);
  // The record of recovery's read, from before the wait, is not shown beside the dialog the wait read.
  assert.equal(ledger.steps[ledger.steps.length - 1].interruption, undefined);
});

test('a miss decided with a dialog in front, which recovery leaves for the next plan line, is not polled', async () => {
  // The dialog is up on the step's first read; the plan answers it on its next line, so recovery leaves it.
  let afterSave = 0;
  const device = app((_t, actions) => {
    if (!actions.includes('press @save')) return view([title, save]);
    afterSave += 1;
    // 1 the Tap's readback: the busy Draft. From the step's first read on: the dialog.
    return afterSave === 1
      ? view([title, busySave])
      : alert([
          element('@prompt', 'Allow?', { kind: 'text' }),
          element('@cancel', 'Cancel'),
          element('@ok', 'OK'),
        ]);
  });
  const ledger = await ledgerOf(
    '1. Tap "Save"\n2. Tap "Continue"\n3. Dismiss the dialog\n',
    device.deps,
  );
  assert.equal(ledger.verdict, 'FAIL');
  assert.equal(ledger.failure!.step, 2);
  assert.match(ledger.failure!.seen, /^TARGET_NOT_FOUND: /);
  assert.doesNotMatch(ledger.failure!.seen, CLAUSE);
  assert.doesNotMatch(ledger.failure!.seen, SURFACE);
  assert.ok(ledger.steps.every((row) => row.implicitWaitMs === undefined));
  assert.deepEqual(device.actions, ['press @save']);
  assert.ok(device.clock() - device.started.get(2)! < 3_000, `ended at ${device.clock()}`);
});

const overlay = (): Screen => ({
  ...view([element('@dismiss', 'Dismiss')], 'dev-redbox'),
  devError: { variant: 'redbox', dismissRef: '@dismiss' },
});

test('a development error overlay that appears during the wait ends it the same way, undismissed', async () => {
  const device = app((t, actions, at) => {
    const saved = at('press @save');
    if (saved === undefined) return view([title, save]);
    return t >= saved + 3_000 ? overlay() : view([title, busySave]);
  });
  const ledger = await ledgerOf(TAPS, device.deps);
  assert.equal(ledger.verdict, 'FAIL');
  assert.match(ledger.failure!.seen, /^TARGET_NOT_FOUND: /);
  assert.match(ledger.failure!.seen, SURFACE);
  assert.deepEqual(device.actions, ['press @save']);
  // The overlay's read is refused before admission, so the failure shows the last admitted screen, the app;
  // the newest capture is the overlay, so the failure is not marked a definite step failure either.
  assert.equal(ledger.failure!.screen?.front, 'app');
  assert.equal(ledger.failure!.kind, undefined);
  assert.ok(device.clock() - device.started.get(2)! < 6_000, `ended at ${device.clock()}`);
});

test('an overlay that recurs during the wait after one was already dismissed keeps its own terminal refusal', async () => {
  // Exactly one read after Save shows the overlay, the sixth; on every later read the app is in front and
  // Continue has arrived. The overlay's own refusal must end the step, not this wait's surface failure.
  let afterSave = 0;
  const device = app((_t, actions) => {
    if (!actions.includes('press @save')) return view([title, save]);
    afterSave += 1;
    if (afterSave === 6) return overlay();
    return afterSave > 6 ? view([review, next]) : view([title, busySave]);
  });
  const sequence: WalkSequence = { observation: 0, devOverlayAccepted: true };
  const outcome = await walkBlock(blocks(TAPS)[0], device.deps, 0, [], undefined, sequence);
  assert.ok(afterSave >= 6, `reads after Save: ${afterSave}`);
  assert.equal(outcome.refusal?.code, 'DEV_REDBOX_ACTION_UNCERTAIN');
  assert.match(outcome.refusal!.message, /appeared again after one was already dismissed/);
  assert.deepEqual(device.actions, ['press @save']);
});

test('recovery that acts first does not renew the allowance: its 15 s still count from the step start', async () => {
  // A dialog is in front on the step's first read; dismissing it takes 3 s. The target lands 16.5 s after the Tap.
  const device = app((t, actions, at) => {
    if (actions.includes('press @continue')) return view([done]);
    const saved = at('press @save');
    if (saved === undefined) return view([title, save]);
    if (!actions.includes('dialog dismiss'))
      return alert([
        element('@prompt', 'Allow?', { kind: 'text' }),
        element('@cancel', 'Cancel'),
        element('@ok', 'OK'),
      ]);
    return t >= saved + 16_500 ? view([review, next]) : view([title, busySave]);
  });
  const dialog = device.deps.dialog;
  device.deps.dialog = async (action, context) => {
    await device.deps.sleep(3_000);
    return dialog(action, context);
  };
  // The Tap's own readback must show its effect, not the dialog.
  const render = device.deps.captureScreen;
  let afterSave = 0;
  device.deps.captureScreen = async (options) => {
    const screen = await render(options);
    if (!device.actions.includes('press @save') || device.actions.includes('dialog dismiss'))
      return screen;
    afterSave += 1;
    return afterSave === 1 ? view([title, busySave]) : screen;
  };
  const ledger = await ledgerOf(TAPS, device.deps);
  assert.equal(ledger.verdict, 'FAIL', 'a renewed allowance would have reached the target');
  assert.match(ledger.failure!.seen, CLAUSE);
  assert.deepEqual(device.actions, ['press @save', 'dialog dismiss']);
  const waited = device.clock() - device.started.get(2)!;
  assert.ok(waited <= WAIT_BUDGET_MS + 600, `waited ${waited}`);
});

test('a step that already sent an action of its own does not poll when its target is then absent', async () => {
  // Continue is below the screen, so the step scrolls toward it; after the scroll it is gone.
  const below = element('@continue', 'Continue', { testID: 'continue', offscreen: true });
  const device = app((_t, actions) =>
    !actions.includes('press @save')
      ? view([title, save])
      : actions.some((action) => action.startsWith('scroll'))
        ? view([review])
        : view([review, below]),
  );
  const ledger = await ledgerOf(TAPS, device.deps);
  assert.equal(ledger.verdict, 'FAIL');
  assert.equal(device.actions.filter((action) => action.startsWith('scroll')).length, 1);
  assert.doesNotMatch(ledger.failure!.seen, CLAUSE);
  assert.ok(ledger.steps.every((row) => row.implicitWaitMs === undefined));
  assert.ok(device.clock() - device.started.get(2)! < 6_000, `ended at ${device.clock()}`);
});

test('when recovery uses up the whole allowance, the step ends with the sentence and a measured zero', async () => {
  const device = app(slowSave(Infinity));
  // Recovery's own read (a presence read) takes 16 s.
  const render = device.deps.captureScreen;
  device.deps.captureScreen = async (options) => {
    if (options?.platformPresence && device.actions.includes('press @save'))
      await device.deps.sleep(16_000);
    return render(options);
  };
  const ledger = await ledgerOf(TAPS, device.deps);
  assert.equal(ledger.verdict, 'FAIL');
  assert.match(ledger.failure!.seen, CLAUSE);
  assert.equal(ledger.steps[ledger.steps.length - 1].implicitWaitMs, 0);
  assert.equal(device.budgeted.length, 0, 'no poll capture started after the deadline');
  assert.deepEqual(device.actions, ['press @save']);
});

test('an allowance that ends on a dialog recovery left for the next step is not marked a definite step failure', async () => {
  // Recovery's read shows a system dialog that the plan's next line answers, so recovery leaves it. The one
  // poll capture then shows the app with Continue, but it sleeps its whole budget on top of its own 100 ms and
  // so completes past the deadline and is not admitted: the reported screen is the dialog, the newest capture
  // the app.
  const prompt = alert([
    element('@prompt', 'Allow?', { kind: 'text' }),
    element('@cancel', 'Cancel'),
    element('@ok', 'OK'),
  ]);
  const device = app((_t, actions) =>
    actions.includes('press @save') ? view([title, busySave]) : view([title, save]),
  );
  const render = device.deps.captureScreen;
  let polls = 0;
  device.deps.captureScreen = async (options) => {
    const screen = await render(options);
    if (!device.actions.includes('press @save')) return screen;
    if (options?.platformPresence) return prompt;
    if (options?.budgetMs === undefined || options.pressGuardRead) return screen;
    polls += 1;
    await device.deps.sleep(options.budgetMs);
    return view([review, next]);
  };
  const ledger = await ledgerOf(
    '1. Tap "Save"\n2. Tap "Continue"\n3. Dismiss the dialog\n',
    device.deps,
  );
  assert.equal(polls, 1, 'one poll capture, which ran out the allowance');
  assert.equal(ledger.verdict, 'FAIL');
  assert.equal(ledger.failure!.step, 2);
  assert.match(ledger.failure!.seen, CLAUSE);
  assert.equal(ledger.failure!.screen?.front, 'dialog');
  assert.equal(ledger.failure!.kind, undefined);
  assert.deepEqual(device.actions, ['press @save']);
});

test('a support walk neither spends nor arms the allowance of the walk around it', async () => {
  // A block walked without recovery, as a login or decline block is: its Tap passes on an absent-free screen.
  const device = app((_t, actions) =>
    actions.includes('press @save') ? view([title, busySave]) : view([title, save]),
  );
  const sequence: WalkSequence = { observation: 0, tapWait: { line: 7 } };
  const outcome = await walkBlock(
    blocks('1. Tap "Save"\n')[0],
    device.deps,
    0,
    [],
    undefined,
    sequence,
    { recover: false },
  );
  assert.equal(outcome.block.outcome, 'pass');
  assert.deepEqual(device.actions, ['press @save']);
  assert.deepEqual(sequence.tapWait, { line: 7 });
});

test('a saved block whose next selector misses after a Tap re-walks that line inside the same allowance', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qaren-tap-wait-'));
  mkdirSync(join(dir, '.qaren'));
  const store: BlockStore = { appRoot: dir, platform: 'ios', appId: 'com.example.app' };
  const plan = '### Save\n1. Tap "Save"\n2. Tap "Continue"\n';
  try {
    const first = app(slowSave(0));
    const saved = (await runPlan(blocks(plan), first.deps, [], store)) as Ledger;
    assert.equal(saved.verdict, 'PASS', JSON.stringify(saved.failure));

    const second = app(slowSave(10_000));
    const ledger = (await runPlan(blocks(plan), second.deps, [], store)) as Ledger;
    assert.match(ledger.path ?? '', /^replay→walk@/);
    assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
    assert.deepEqual(second.actions, ['press @save', 'press @continue']);
    const walked = ledger.steps.filter((row) => row.outcome === 'pass').at(-1)!;
    assert.ok(walked.implicitWaitMs! >= 8_000, `implicitWaitMs ${walked.implicitWaitMs}`);

    // The replay pass spends 8 s on the screenshot of its miss. The target lands 19 s after the Tap: more than
    // 15 s after the replay pass took the allowance, less than 15 s after the re-walk began.
    const slow = app(slowSave(19_000));
    const shoot = slow.deps.screenshot;
    let slept = false;
    slow.deps.screenshot = async (name) => {
      if (name.includes('line3') && !slept) {
        slept = true;
        await slow.deps.sleep(8_000);
      }
      return shoot(name);
    };
    const late = (await runPlan(blocks(plan), slow.deps, [], store)) as Ledger;
    assert.match(late.path ?? '', /^replay→walk@/);
    assert.equal(late.verdict, 'FAIL', 'the re-walk must not get a second 15 s');
    assert.match(late.failure!.seen, CLAUSE);
    assert.deepEqual(slow.actions, ['press @save']);
    const failedAt = late.steps[late.steps.length - 1].t;
    const began = slow.started.get(3)!;
    assert.ok(failedAt - began <= WAIT_BUDGET_MS + 600, `the line ran ${failedAt - began} ms`);
    assert.ok(began + WAIT_BUDGET_MS < 19_000 + 600, 'the target landed after the first deadline');

    // The allowance bounds the poll only. A target that is already there when the re-walk first reads is acted
    // on as on any attempt, however long the replay pass took: 16 s lost, the target on screen since 10 s.
    const present = app(slowSave(10_000));
    const shootPresent = present.deps.screenshot;
    let sleptPresent = false;
    present.deps.screenshot = async (name) => {
      if (name.includes('line3') && !sleptPresent) {
        sleptPresent = true;
        await present.deps.sleep(16_000);
      }
      return shootPresent(name);
    };
    const direct = (await runPlan(blocks(plan), present.deps, [], store)) as Ledger;
    assert.equal(direct.verdict, 'PASS', JSON.stringify(direct.failure));
    assert.deepEqual(present.actions, ['press @save', 'press @continue']);
    assert.equal(
      direct.steps.filter((row) => row.outcome === 'pass').at(-1)!.implicitWaitMs,
      undefined,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Recovery's record decides whether a Tap's wait opens. Only `no-candidate`, recovery finding nothing to
// dismiss on a complete app read, or an earlier dismissal, opens it.
// Every other veto, the previous-plan-press veto and any withheld clause keep the step's immediate result and
// receipt, as on the base. In the rows below Continue lands 3 s after Save, so a build that waited anyway would
// press it.
const lateBy3 =
  (extra: Element[] = []): Render =>
  (t, actions, at) => {
    if (actions.includes('press @continue')) return view([done]);
    const saved = at('press @save');
    if (saved === undefined) return view([title, save, note]);
    return t >= saved + 3_000 ? view([review, next]) : view([title, busySave, note, ...extra]);
  };

// The base's capture count and clock for V9's two variants, recorded on the base build.
const V9_BASE = { coverage: [10, 1000], currentTarget: [10, 1000] };

// What the base shows for the failing step, and that nothing was read or slept for a wait.
const kept = (ledger: Ledger, device: App) => {
  const row = ledger.steps[ledger.steps.length - 1];
  assert.equal(ledger.verdict, 'FAIL');
  assert.equal(ledger.failure!.step, 2);
  assert.match(
    ledger.failure!.seen,
    /^TARGET_NOT_FOUND: no eligible element labelled or identified "continue" is on screen/i,
  );
  assert.doesNotMatch(ledger.failure!.seen, CLAUSE);
  assert.doesNotMatch(ledger.failure!.seen, SURFACE);
  assert.equal(row.implicitWaitMs, undefined);
  assert.deepEqual(device.actions, ['press @save']);
  assert.equal(device.budgeted.length, 0, 'no poll capture');
  return {
    seen: ledger.failure!.seen,
    subreason: ledger.failure!.subreason,
    suggestion: ledger.failure!.suggestion,
    kind: ledger.failure!.kind,
    interruption: row.interruption,
    captures: device.captures(),
    clock: device.clock(),
  };
};

test('V1 a previous-plan-press veto keeps the base receipt: no wait', async () => {
  // A Close control beside the busy Save: the screen the planned Tap opened, so recovery withholds it.
  const device = app(lateBy3([element('@close', 'Close')]));
  const got = kept(await ledgerOf(TAPS, device.deps), device);
  assert.equal(got.subreason, 'previous-plan-press');
  assert.match(got.seen, /automatic app dismissal was withheld/);
  assert.match(
    got.seen,
    /; the screen is not a strict permission opt-in, so nothing was dismissed/,
  );
  assert.deepEqual(got.interruption, {
    considered: true,
    outcome: 'vetoed',
    veto: 'previous-plan-press',
    targetLine: 2,
    targetKind: 'press',
    soleDecline: false,
  });
  // No sole decline, so the base gives the previous-plan-press words without a plan edit.
  assert.equal(got.suggestion, undefined);
  assert.equal(got.kind, 'step');
  assert.deepEqual([got.captures, got.clock], [4, 400]);
});

test('V2 a withheld clause keeps the base receipt: Android recovery could not read presence', async () => {
  // Recovery's presence read is taken but its native presence coverage is incomplete, so the walker refuses it
  // (SCREEN_EVIDENCE_INCOMPLETE) and, with presence unavailable on Android, recovery withholds instead.
  const device = app(lateBy3(), { platform: 'android', presenceUnavailable: true });
  const render = device.deps.captureScreen;
  device.deps.captureScreen = async (options) => {
    const screen = await render(options);
    return options?.platformPresence && device.started.has(2)
      ? {
          ...screen,
          captureCoverage: { native: 'complete', react: 'complete' },
          coverage: { native: 'incomplete', react: 'complete' },
        }
      : screen;
  };
  const got = kept(await ledgerOf(TAPS, device.deps), device);
  assert.match(
    got.seen,
    /; recovery could not read the screen's presence evidence, so nothing was dismissed;/,
  );
  assert.equal(
    got.suggestion,
    'the target of line 2 was not on the last observed screen, which lists 1 enabled controls in failure.screen; consider reading that screen in source and inserting the missing step before line 2',
  );
  assert.equal(got.interruption, undefined);
  assert.equal(got.subreason, 'absent');
  assert.deepEqual([got.captures, got.clock], [4, 400]);
});

test('V3 a later-target veto keeps the base receipt: no wait', async () => {
  // The plan's third line targets Finish by its testID, and Finish is on the busy screen.
  const device = app(lateBy3([element('@finish', 'Finish', { testID: 'finish' })]));
  const got = kept(await ledgerOf(`${TAPS}3. Tap "finish"\n`, device.deps), device);
  assert.match(got.seen, /because the later planned item at line 3 may target it/);
  assert.equal(
    got.suggestion,
    'the target of line 2 was not on the last observed screen, which lists 2 enabled controls in failure.screen; consider reading that screen in source and inserting the missing step before line 2',
  );
  assert.deepEqual(got.interruption, {
    considered: true,
    outcome: 'vetoed',
    veto: 'later-target',
    provenance: 'presence',
    targetLine: 3,
    targetKind: 'press',
    soleDecline: false,
  });
  assert.deepEqual([got.captures, got.clock], [4, 400]);
});

test('V4 a current-target veto keeps the base receipt: no wait', async () => {
  // Recovery's own read shows Continue, which the step's read missed. The plan names it by its testID, which
  // recovery's on-screen test matches.
  const device = app(lateBy3());
  const render = device.deps.captureScreen;
  device.deps.captureScreen = async (options) => {
    const screen = await render(options);
    return options?.platformPresence && device.started.has(2)
      ? view([title, busySave, note, next])
      : screen;
  };
  const got = kept(await ledgerOf('1. Tap "Save"\n2. Tap "continue"\n', device.deps), device);
  assert.equal(
    got.suggestion,
    'on the last observation the target of line 2 was on screen but could not take this step; compare its role and state in failure.screen with the step',
  );
  assert.deepEqual(got.interruption, {
    considered: true,
    outcome: 'vetoed',
    veto: 'current-target',
    targetLine: 2,
    targetKind: 'press',
    soleDecline: false,
  });
  assert.deepEqual([got.captures, got.clock], [4, 400]);
});

test('V5 a coverage veto keeps the base receipt: no wait', async () => {
  // Recovery's own read is admitted but its React coverage is incomplete, so a cover may be there unseen.
  const device = app(lateBy3());
  const render = device.deps.captureScreen;
  device.deps.captureScreen = async (options) => {
    const screen = await render(options);
    return options?.platformPresence && device.started.has(2)
      ? { ...screen, coverage: { native: 'complete', react: 'incomplete' } }
      : screen;
  };
  const got = kept(await ledgerOf(TAPS, device.deps), device);
  assert.equal(
    got.suggestion,
    'the target of line 2 was not on the last observed screen, which lists 1 enabled controls in failure.screen; consider reading that screen in source and inserting the missing step before line 2',
  );
  assert.deepEqual(got.interruption, {
    considered: true,
    outcome: 'vetoed',
    veto: 'coverage',
    soleDecline: false,
  });
  assert.deepEqual([got.captures, got.clock], [4, 400]);
});

test('V6 a dismissal by recovery does not close the wait, and its record stays on the row', async () => {
  // A Wait passes on the decline-free busy screen, so the planned Tap's protection lapses; then a sheet with
  // only Close is up when the Tap reads. Recovery dismisses it, the retry misses, and the wait opens.
  const plan = '1. Tap "Save"\n2. Wait for "Save draft"\n3. Tap "Continue"\n';
  const sheet = view([
    element('@promo', 'New feature', { kind: 'text' }),
    element('@close', 'Close'),
  ]);
  for (const [delay, verdict] of [
    [6_000, 'PASS'],
    [Infinity, 'FAIL'],
  ] as const) {
    const device = app(slowSave(delay));
    const render = device.deps.captureScreen;
    device.deps.captureScreen = async (options) => {
      const screen = await render(options);
      return device.started.has(3) && !device.actions.includes('press @close') ? sheet : screen;
    };
    const ledger = await ledgerOf(plan, device.deps);
    assert.equal(ledger.verdict, verdict, JSON.stringify(ledger.failure));
    const last = ledger.steps[ledger.steps.length - 1];
    assert.equal(last.line, 3);
    assert.equal(last.interruption?.outcome, 'dismissed');
    assert.ok(last.implicitWaitMs !== undefined, 'the wait opened');
    if (verdict === 'PASS')
      assert.deepEqual(device.actions, ['press @save', 'press @close', 'press @continue']);
    else {
      assert.deepEqual(device.actions, ['press @save', 'press @close']);
      assert.match(
        ledger.failure!.seen,
        /; the step did not find it within its 15 s allowance after the Tap at line 1/,
      );
    }
  }
});

test('V7 a capture the runner refuses during the wait keeps its own refusal', async () => {
  const device = app(lateBy3());
  const render = device.deps.captureScreen;
  device.deps.captureScreen = async (options) => {
    if (device.started.has(2) && options?.budgetMs !== undefined && !options.pressGuardRead)
      throw new NativeSnapshotIncomplete(12, ['retry-deadline']);
    return render(options);
  };
  const ledger = await ledgerOf(TAPS, device.deps);
  assert.equal(ledger.verdict, 'REFUSED');
  const row = ledger.steps[ledger.steps.length - 1];
  assert.equal(row.reason, 'NATIVE_SNAPSHOT_INCOMPLETE');
  assert.equal(row.block, 'native-snapshot');
  assert.doesNotMatch(
    JSON.stringify(ledger),
    /allowance after the Tap|another surface was in front/,
  );
  assert.deepEqual(device.actions, ['press @save']);
});

test('V8 an ambiguity raised while a found target is enriched keeps its own outcome', async () => {
  // Continue arrives inside a larger container that carries the same label, so the match needs label
  // provenance, and none can be read.
  const nodes: NativeNode[] = [
    { ref: '@e0', type: 'Application', rect: { x: 0, y: 0, width: 400, height: 800 } },
    { ref: '@e1', parentIndex: 0, type: 'Window', rect: { x: 0, y: 0, width: 400, height: 800 } },
    {
      ref: '@e2',
      parentIndex: 1,
      type: 'StaticText',
      label: 'Review saved draft',
      rect: { x: 20, y: 100, width: 360, height: 30 },
    },
    {
      ref: '@e3',
      parentIndex: 1,
      type: 'Other',
      label: 'Continue',
      hittable: true,
      rect: { x: 0, y: 560, width: 400, height: 120 },
    },
    {
      ref: '@e4',
      parentIndex: 3,
      type: 'Button',
      label: 'Continue',
      hittable: true,
      rect: { x: 20, y: 600, width: 360, height: 48 },
    },
  ];
  const device = app((t, actions, at) => {
    const saved = at('press @save');
    if (saved === undefined) return view([title, save, note]);
    return t >= saved + 3_000
      ? joinScreen(nodes, [], 'app', { native: 'complete', react: 'complete' })
      : view([title, busySave, note]);
  });
  const ledger = await ledgerOf(TAPS, device.deps);
  assert.equal(ledger.verdict, 'FAIL');
  assert.match(
    ledger.failure!.seen,
    /^TARGET_AMBIGUOUS: candidate label provenance was unavailable within the observation budget/,
  );
  assert.doesNotMatch(ledger.failure!.seen, CLAUSE);
  assert.doesNotMatch(ledger.failure!.seen, SURFACE);
  const row = ledger.steps[ledger.steps.length - 1];
  assert.ok(row.implicitWaitMs! >= 2_000, `implicitWaitMs ${row.implicitWaitMs}`);
  assert.equal(row.interruption, undefined);
  assert.deepEqual(device.actions, ['press @save']);
});

test("V9 after a dismissal, a later veto on recovery's next read keeps the base receipt: no wait", async () => {
  // As in V6, recovery dismisses a Close-only sheet on attempt 1. On the retry its read is incomplete (coverage),
  // or shows the step's target (current-target); the line keeps the dismissal record, and the step does not wait.
  const sheet = view([
    element('@promo', 'New feature', { kind: 'text' }),
    element('@close', 'Close'),
  ]);
  for (const variant of ['coverage', 'current-target'] as const) {
    const plan = `1. Tap "Save"\n2. Wait for "Save draft"\n3. Tap "${variant === 'coverage' ? 'Continue' : 'continue'}"\n`;
    const device = app(slowSave(6_000));
    const render = device.deps.captureScreen;
    device.deps.captureScreen = async (options) => {
      const screen = await render(options);
      if (!device.started.has(3)) return screen;
      if (!device.actions.includes('press @close')) return sheet;
      if (!options?.platformPresence) return screen;
      return variant === 'coverage'
        ? { ...screen, coverage: { native: 'complete', react: 'incomplete' } }
        : view([title, busySave, note, next]);
    };
    const ledger = await ledgerOf(plan, device.deps);
    assert.equal(ledger.verdict, 'FAIL', variant);
    assert.equal(ledger.failure!.step, 3, variant);
    assert.match(ledger.failure!.seen, /^TARGET_NOT_FOUND: /, variant);
    assert.doesNotMatch(ledger.failure!.seen, CLAUSE, variant);
    assert.doesNotMatch(ledger.failure!.seen, SURFACE, variant);
    const rows = ledger.steps.filter((row) => row.line === 3);
    assert.ok(
      rows.every((row) => row.implicitWaitMs === undefined),
      `${variant} must not poll`,
    );
    assert.equal(rows.at(-1)!.interruption?.outcome, 'dismissed', variant);
    assert.deepEqual(device.actions, ['press @save', 'press @close'], variant);
    assert.deepEqual(
      [device.captures(), device.clock()],
      variant === 'coverage' ? V9_BASE.coverage : V9_BASE.currentTarget,
      variant,
    );
  }
});

test('T21 recovery leaves a dialog the next line answers: the wait opens and ends on it at once', async () => {
  // The step's own read has the app in front; recovery's read shows a dialog that line 3 answers, so recovery
  // leaves it and records nothing. The wait opens, its first read shows the dialog, and the wait ends there.
  const prompt = alert([
    element('@prompt', 'Allow?', { kind: 'text' }),
    element('@cancel', 'Cancel'),
    element('@ok', 'OK'),
  ]);
  const device = app((_t, actions) =>
    actions.includes('press @save') ? view([title, busySave]) : view([title, save]),
  );
  const render = device.deps.captureScreen;
  device.deps.captureScreen = async (options) => {
    const screen = await render(options);
    if (!device.started.has(2)) return screen;
    return options?.platformPresence || options?.budgetMs !== undefined ? prompt : screen;
  };
  const ledger = await ledgerOf(`${TAPS}3. Dismiss the dialog\n`, device.deps);
  assert.equal(ledger.verdict, 'FAIL');
  assert.equal(ledger.failure!.step, 2);
  assert.match(ledger.failure!.seen, SURFACE);
  assert.doesNotMatch(ledger.failure!.seen, CLAUSE);
  assert.equal(ledger.failure!.screen?.front, 'dialog');
  assert.equal(ledger.failure!.kind, undefined);
  const row = ledger.steps[ledger.steps.length - 1];
  assert.equal(row.interruption, undefined);
  assert.ok(row.implicitWaitMs !== undefined, 'the wait opened');
  assert.ok(row.implicitWaitMs! <= 200, `implicitWaitMs ${row.implicitWaitMs}`);
  assert.deepEqual(device.actions, ['press @save']);
});
