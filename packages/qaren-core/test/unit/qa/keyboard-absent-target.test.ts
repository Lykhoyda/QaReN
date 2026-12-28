import '../../helpers/private-tmp.ts';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join as joinPath } from 'node:path';
import { test } from 'node:test';
import { parsePlan } from '../../../dist/qa/plan.js';
import { prepareTarget } from '../../../dist/qa/resolve.js';
import {
  join,
  modalCoverDiagnostic,
  type NativeNode,
  type Screen,
} from '../../../dist/qa/screen.js';
import { replayBlock, runPlan, walkBlock, type WalkerDeps } from '../../../dist/qa/walker.js';
import type { Ledger } from '../../../dist/qa/ledger.js';
import { choice, scriptedJudge } from './judgment-fixtures.ts';
import { formWithCancel } from './modal-fixtures.ts';

const tap = () => parsePlan('1. Tap "submit"\n').blocks![0];

function screen(
  options: {
    keyboard?: boolean;
    target?: boolean;
    x?: number;
    excludedTwins?: boolean;
    opener?: boolean;
  } = {},
): Screen {
  const nodes: NativeNode[] = [
    { ref: '@app', type: 'Application', rect: { x: 0, y: 0, width: 400, height: 800 } },
    {
      ref: '@window',
      type: 'Window',
      parentIndex: 0,
      rect: { x: 0, y: 0, width: 400, height: 800 },
    },
    { ref: '@heading', type: 'StaticText', parentIndex: 1, label: 'Form' },
    ...(options.opener
      ? [
          {
            ref: '@open',
            type: 'Button',
            parentIndex: 1,
            identifier: 'open',
            label: 'Open',
            hittable: true,
            rect: { x: 20, y: 100, width: 100, height: 44 },
          },
        ]
      : []),
    ...(options.target
      ? [
          {
            ref: '@submit',
            type: 'Button',
            parentIndex: 1,
            identifier: 'submit',
            label: 'Continue',
            hittable: true,
            rect: {
              x: options.x ?? 20,
              y: options.excludedTwins ? 900 : 200,
              width: 100,
              height: 44,
            },
          },
        ]
      : []),
  ];
  if (options.excludedTwins) nodes.push({ ...nodes.at(-1)!, ref: '@twin' });
  return {
    ...join(
      nodes,
      [],
      'app',
      { native: 'complete', react: 'complete' },
      {
        hosts: [],
        complete: true,
        typography: {
          version: 1,
          complete: true,
          durationMs: 1,
          coordinateSpace: 'window-points',
          nodes: [],
        },
      },
      {
        source: 'xcui-live',
        nodes: nodes.map(() => ({ status: 'observed', labelSource: 'direct' })),
      },
    ),
    keyboardVisible: options.keyboard ?? false,
  };
}

function device(initial: Screen) {
  let current = initial;
  let time = 0;
  const actions: string[] = [];
  const notes: string[] = [];
  const captures: Array<{ presence: boolean; typography: boolean }> = [];
  const deps: WalkerDeps = {
    platform: 'ios',
    async captureScreen(options) {
      const presence = options?.platformPresence === true;
      const typography = presence || options?.typography === true;
      captures.push({ presence, typography });
      time += 100;
      return typography ? current : { ...current, elements: [...current.elements] };
    },
    async dismissKeyboard(context) {
      context.authorize();
      actions.push('dismiss');
      return 'js';
    },
    async press(ref, context) {
      context.authorize();
      actions.push(`press ${ref}`);
      return { ok: true, proven: true };
    },
    async fill() {
      throw new Error('unexpected fill');
    },
    async scroll() {
      throw new Error('unexpected scroll');
    },
    async back() {
      throw new Error('unexpected back');
    },
    async dialog(_action, context) {
      context.authorize();
      actions.push('dialog');
      return { ok: true, proven: true, executed: true };
    },
    async hideDevMenu() {
      throw new Error('unexpected dev menu');
    },
    async screenshot(name) {
      return name;
    },
    now: () => time,
    async sleep(ms) {
      time += ms;
    },
    row() {},
    note: (line) => notes.push(line),
  };
  return {
    deps,
    actions,
    captures,
    notes,
    show: (next: Screen) => {
      current = next;
    },
  };
}

test('an absent quoted Tap hides the keyboard once, resolves again and passes on the same attempt', async () => {
  const initial = screen({ keyboard: true });
  assert.equal(modalCoverDiagnostic(initial)?.modalCount, 0);
  assert.equal(modalCoverDiagnostic(initial)?.refused, 'modal-count');
  const f = device(initial);
  const dismiss = f.deps.dismissKeyboard!;
  f.deps.dismissKeyboard = async (context) => {
    const via = await dismiss(context);
    f.show(screen({ target: true }));
    return via;
  };
  const outcome = await walkBlock(tap(), f.deps);
  assert.equal(outcome.block.outcome, 'pass', outcome.failure?.seen);
  assert.deepEqual(f.actions, ['dismiss', 'press @submit']);
  assert.equal(outcome.rows.at(-1)?.keyboardCleared, 'js');
  assert.equal(outcome.rows.at(-1)?.attempt, 1);
  assert.equal(outcome.rows.at(-1)?.retryCause, undefined);
  assert.ok(f.notes.includes('keyboard-clearance {"line":1,"via":"js","hidden":true}'));
  assert.equal(
    f.captures.some((capture) => capture.presence),
    false,
  );
});

// QARE-1572 hands a saved first Tap's launch allowance to its plan line; that must not keep the keyboard up.
test('a saved first Tap whose target the keyboard hides still hides it at once', async () => {
  const appRoot = mkdtempSync(joinPath(tmpdir(), 'qaren-saved-keyboard-'));
  mkdirSync(joinPath(appRoot, '.qaren'));
  const store = { appRoot, platform: 'ios' as const, appId: 'com.example.app' };
  const plan = parsePlan('## QA\n\n### Submit\n\n1. Tap "submit"\n').blocks!;
  const seed = (await runPlan(plan, device(screen({ target: true })).deps, [], store)) as Ledger;
  assert.deepEqual(seed.blocksWritten, ['submit'], JSON.stringify(seed));
  const f = device(screen({ keyboard: true }));
  const dismiss = f.deps.dismissKeyboard!;
  f.deps.dismissKeyboard = async (context) => {
    const via = await dismiss(context);
    f.show(screen({ target: true }));
    return via;
  };
  const ledger = (await runPlan(plan, f.deps, [], store)) as Ledger;
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
  assert.deepEqual(f.actions, ['dismiss', 'press @submit']);
  assert.ok(f.deps.now() < 3_000, `ended at ${f.deps.now()} ms`);
});

test('a target appearing during modal proof is resolved without an absent-target dismissal', async () => {
  const f = device(screen({ keyboard: true }));
  const acquire = f.deps.captureScreen;
  f.deps.captureScreen = async (options) => {
    if (options?.typography) f.show(screen({ target: true }));
    return acquire(options);
  };
  const outcome = await walkBlock(tap(), f.deps);
  assert.equal(outcome.block.outcome, 'pass', outcome.failure?.seen);
  assert.deepEqual(f.actions, ['press @submit']);
  assert.equal(f.captures.filter((capture) => capture.typography).length, 1);
});

for (const source of ['descendant', 'direct'] as const) {
  test(`a nested target appearing during modal proof respects ${source} label provenance`, async () => {
    const f = device(screen({ keyboard: true }));
    const acquire = f.deps.captureScreen;
    f.deps.captureScreen = async (options) => {
      if (options?.typography)
        f.show({
          ...join(
            [
              {
                ref: '@app',
                type: 'Application',
                rect: { x: 0, y: 0, width: 400, height: 800 },
              },
              {
                ref: '@container',
                type: 'Other',
                parentIndex: 0,
                label: 'Continue',
                hittable: true,
                rect: { x: 10, y: 150, width: 300, height: 200 },
              },
              {
                ref: '@continue',
                type: 'Button',
                parentIndex: 1,
                label: 'Continue',
                hittable: true,
                rect: { x: 20, y: 200, width: 100, height: 44 },
              },
            ],
            [],
            'app',
            { native: 'complete', react: 'complete' },
          ),
          keyboardVisible: false,
        });
      return acquire(options);
    };
    f.deps.readLabelProvenance = async (refs) => {
      assert.deepEqual(refs, ['@container', '@continue']);
      return [
        { ref: '@container', labelSource: source },
        { ref: '@continue', labelSource: 'direct' },
      ];
    };
    const outcome = await walkBlock(parsePlan('1. Tap "Continue"').blocks![0], f.deps);
    assert.equal(outcome.block.outcome, source === 'descendant' ? 'pass' : 'fail');
    assert.deepEqual(f.actions, source === 'descendant' ? ['press @continue'] : []);
    if (source === 'descendant')
      assert.equal(
        f.captures.some((capture) => capture.presence),
        false,
      );
    else assert.match(JSON.stringify(outcome.failure?.seen), /TARGET_AMBIGUOUS/);
  });
}

test('a modal appearing during modal proof prevents absent-target dismissal', async () => {
  const f = device(screen({ keyboard: true }));
  const acquire = f.deps.captureScreen;
  f.deps.captureScreen = async (options) => {
    if (options?.typography) f.show({ ...formWithCancel(true, 'Stay'), keyboardVisible: true });
    return acquire(options);
  };
  const outcome = await walkBlock(tap(), f.deps);
  assert.equal(outcome.block.outcome, 'fail');
  assert.equal(f.actions.includes('dismiss'), false);
});

for (const hidden of [true, false]) {
  test(`a still absent Tap reports that the keyboard ${hidden ? 'was hidden' : 'could not be hidden'} and preserves surface recovery`, async () => {
    const f = device(screen({ keyboard: true }));
    const dismiss = f.deps.dismissKeyboard!;
    f.deps.dismissKeyboard = async (context) => {
      await dismiss(context);
      f.show({ ...formWithCancel(false), keyboardVisible: !hidden });
      return hidden ? 'js' : 'none';
    };
    const outcome = await walkBlock(tap(), f.deps);
    assert.equal(outcome.block.outcome, 'fail');
    assert.deepEqual(f.actions, ['dismiss']);
    assert.match(
      JSON.stringify(outcome.failure?.seen),
      hidden
        ? /; the keyboard was hidden and the target is still not found/
        : /; the keyboard could not be hidden/,
    );
    assert.equal(f.captures.filter((capture) => capture.presence).length, 1);
    // Without the TARGET_NOT_FOUND surface proof this form's Cancel would be pressed.
    assert.equal(outcome.rows.at(-1)?.interruption?.veto, 'uncovered-target');
    assert.equal(outcome.rows.at(-1)?.keyboardCleared, hidden ? 'js' : undefined);
  });
}

test('recovery retry cannot dismiss the keyboard a second time for an absent target', async () => {
  const f = device(screen({ keyboard: true }));
  const acquire = f.deps.captureScreen;
  f.deps.captureScreen = async (options) => {
    if (options?.platformPresence && !f.actions.includes('dialog')) {
      const dialog = screen();
      dialog.front = 'dialog';
      f.show(dialog);
    }
    return acquire(options);
  };
  const dialog = f.deps.dialog;
  f.deps.dialog = async (action, context) => {
    const result = await dialog(action, context);
    f.show(screen({ keyboard: true }));
    return result;
  };
  const outcome = await walkBlock(tap(), f.deps);
  assert.equal(outcome.block.outcome, 'fail');
  assert.deepEqual(f.actions, ['dismiss', 'dialog']);
  assert.ok(outcome.rows.some((row) => row.outcome === 'retry'));
});

test('dismissal that navigates resolves the target at its new screen position', async () => {
  const f = device(screen({ keyboard: true }));
  const dismiss = f.deps.dismissKeyboard!;
  f.deps.dismissKeyboard = async (context) => {
    const via = await dismiss(context);
    const next = screen({ target: true, x: 180 });
    next.elements.find((e) => e.ref === '@submit')!.ref = '@new-submit';
    f.show(next);
    return via;
  };
  f.deps.press = async (ref, context) => {
    context.authorize();
    f.actions.push(`press ${ref}`);
    assert.equal(ref, '@new-submit');
    return { ok: true, proven: true };
  };
  const outcome = await walkBlock(tap(), f.deps);
  assert.equal(outcome.block.outcome, 'pass', outcome.failure?.seen);
  assert.deepEqual(f.actions, ['dismiss', 'press @new-submit']);
});

for (const variant of [
  'disabled',
  'set-aside',
  'ambiguous',
  'replay',
  'dialog',
  'modal',
  'hidden',
  'android',
  'guard-disabled',
  'fill',
  'launch',
  'no-modal-proof',
] as const) {
  test(`absent-target clearance does not dismiss for ${variant}`, async () => {
    const initial =
      variant === 'modal'
        ? { ...formWithCancel(true, 'Stay'), keyboardVisible: true }
        : screen({
            keyboard: variant !== 'hidden',
            target: ['disabled', 'set-aside', 'ambiguous'].includes(variant),
            excludedTwins: variant === 'set-aside',
          });
    const block = variant === 'fill' ? parsePlan('1. Fill "submit" with "Ada"').blocks![0] : tap();
    if (variant === 'disabled') initial.elements.find((e) => e.ref === '@submit')!.disabled = true;
    if (variant === 'set-aside' || variant === 'ambiguous') {
      const target = initial.elements.find((e) => e.ref === '@submit')!;
      if (variant === 'ambiguous') initial.elements.push({ ...target, ref: '@twin' });
      if (variant === 'set-aside') {
        const refused = prepareTarget(block.items[0], initial);
        assert.ok('refuse' in refused && refused.refuse === 'TARGET_NOT_FOUND');
        assert.ok(!('missing' in refused));
      }
    }
    if (variant === 'dialog') initial.front = 'dialog';
    if (variant === 'no-modal-proof') initial.elements = [...initial.elements];
    const f = device(initial);
    if (variant === 'android') f.deps.platform = 'android';
    if (variant === 'guard-disabled') delete f.deps.dismissKeyboard;
    const replayed =
      variant === 'replay'
        ? replayBlock(block, {
            header: { appId: 'app', plan: block.slug, planHash: block.planHash, platform: 'ios' },
            steps: [{ kind: 'press', raw: block.items[0].raw, selector: { id: 'submit' } }],
          })
        : block;
    if (variant === 'launch') await runPlan([replayed], f.deps);
    else await walkBlock(replayed, f.deps);
    assert.equal(f.actions.includes('dismiss'), false);
    if (!['modal', 'no-modal-proof'].includes(variant))
      assert.equal(
        f.captures.some((capture) => capture.typography && !capture.presence),
        false,
      );
  });
}

test('a name-mismatched phrase target does not dismiss the keyboard', async () => {
  const initial = screen({ keyboard: true, target: true });
  const f = device(initial);
  f.deps.judge = scriptedJudge((questions) => ({ target_1: choice(questions.target_1) }));
  const outcome = await walkBlock(parsePlan('1. Tap the Save button').blocks![0], f.deps);
  assert.match(JSON.stringify(outcome.failure?.seen), /TARGET_NOT_FOUND/);
  assert.deepEqual(f.actions, []);
});

test('after a passed Tap, an absent quoted Tap under the keyboard still hides it at once instead of waiting', async () => {
  const f = device(screen({ opener: true }));
  const press = f.deps.press;
  f.deps.press = async (ref, context) => {
    const result = await press(ref, context);
    if (ref === '@open') f.show(screen({ keyboard: true }));
    return result;
  };
  const dismiss = f.deps.dismissKeyboard!;
  f.deps.dismissKeyboard = async (context) => {
    const via = await dismiss(context);
    f.show(screen({ target: true }));
    return via;
  };
  const started = f.deps.now();
  const ledger = (await runPlan(
    parsePlan('1. Tap "open"\n2. Tap "submit"\n').blocks!,
    f.deps,
  )) as Ledger;
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
  assert.deepEqual(f.actions, ['press @open', 'dismiss', 'press @submit']);
  assert.ok(ledger.steps.every((row) => row.implicitWaitMs === undefined));
  assert.ok(f.deps.now() - started < 3_000, `took ${f.deps.now() - started} ms`);
});
