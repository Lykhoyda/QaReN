import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parsePlan } from '../../../dist/qa/plan.js';
import { renderReason } from '../../../dist/qa/untrusted.js';
import {
  join,
  modalCoverDiagnostic,
  type NativeNode,
  type ReactHostEvidence,
} from '../../../dist/qa/screen.js';
import { runPlan, walkBlock } from '../../../dist/qa/walker.js';
import { hiddenCard, type HiddenCardRead } from './ios-hidden-card-captures.ts';
import { scriptedJudge, walker } from './judgment-fixtures.ts';

const CAPTION = 'Appointment';
const VALUE = 'Monday, Autumn';
const FULL = 'Schedule, Monday,  Autumn, Edit';
const frame = (y: number) => ({ x: 16, y, width: 184, height: 48 });

function node(
  ref: string,
  type: string,
  label: string,
  y: number,
  extra: Partial<NativeNode> = {},
): NativeNode {
  return { ref, type, label, enabled: true, hittable: true, rect: frame(y), ...extra };
}

function observe(rows: NativeNode[], hosts: ReactHostEvidence['hosts'] = [], complete = true) {
  const screen = join(
    [
      { ref: '@app', type: 'Application', rect: { x: 0, y: 0, width: 402, height: 874 } },
      {
        ref: '@window',
        type: 'Window',
        parentIndex: 0,
        rect: { x: 0, y: 0, width: 402, height: 874 },
      },
      ...rows.map((entry, i) => ({ index: i + 2, parentIndex: 1, ...entry })),
    ],
    hosts.flatMap((host) =>
      host.capabilities.press
        ? [
            {
              role: host.role ?? 'button',
              testID: host.testID,
              capabilities: { press: true, fill: false },
            },
          ]
        : [],
    ),
    'app',
    { native: 'unknown', react: 'complete' },
    {
      complete: true,
      hosts,
      typography: {
        version: 1,
        complete: true,
        durationMs: 1,
        coordinateSpace: 'window-points',
        nodes: hosts.map((host, hostIndex) => ({
          hostIndex,
          parentHostIndex: null,
          rootIndex: 0,
          hostType: 'RCTView',
          rect: rows.find((row) => row.identifier === host.testID)!.rect!,
          text: { kind: 'none' },
        })),
      },
    },
    undefined,
    complete ? 'complete' : 'incomplete',
  );
  return {
    ...screen,
    captureCoverage: {
      native: complete ? ('complete' as const) : ('incomplete' as const),
      react: 'complete' as const,
    },
  };
}

const caption = () => node('@caption', 'StaticText', CAPTION, 108);
const control = (label = CAPTION, extra: Partial<NativeNode> = {}) =>
  node('@control', 'Button', label, 180, { identifier: 'qa-a4-control', ...extra });
const androidCaption = (clickable: boolean | undefined = false) =>
  node('@caption', 'android.widget.TextView', CAPTION, 108, {
    identifier: 'qa-a4-caption',
    visibleToUser: true,
    clickable,
  });
const androidControl = (label = CAPTION) =>
  node('@control', 'android.widget.Button', label, 180, {
    identifier: 'qa-a4-control',
    visibleToUser: true,
    clickable: true,
  });
const controlHost = {
  testID: 'qa-a4-control',
  role: 'button',
  roleSource: 'accessibilityRole' as const,
  capabilities: { press: true as const },
};

const a4Block = () => parsePlan(`1. Tap "${VALUE}"`).blocks![0];
const exactControl = (y = 290) => node('@exact', 'Button', VALUE, y, { identifier: 'qa-a4-exact' });
const aliasControl = (y = 170, ref = '@control') => ({ ...control(FULL), ref, rect: frame(y) });
const literalJudge = () => scriptedJudge(() => assert.fail('literal action called model'));
const idAdvice =
  'Quote a testID that uniquely identifies the intended control, or add a unique testID in app source.';

function scrollDevice(initial: ReturnType<typeof observe>, after: ReturnType<typeof observe>) {
  const f = walker([], literalJudge());
  let current = initial;
  let afterScrollReads = 0;
  f.deps.platform = 'ios';
  f.deps.captureScreen = async () => {
    if (current === after) afterScrollReads += 1;
    return current;
  };
  f.deps.scroll = async (direction, context) => {
    context.authorize();
    f.actions.push(`scroll ${direction}`);
    current = after;
    return { ok: true, proven: true };
  };
  f.deps.press = async (ref, context) => {
    context.authorize();
    f.actions.push(`press ${ref}`);
    return { ok: true, proven: true };
  };
  return { ...f, afterScrollReads: () => afterScrollReads };
}

test('D1 the existing mixed-label refusal reports a proven static caption on both platforms', async () => {
  for (const [platform, rows] of [
    ['ios', [caption(), control()]],
    ['android', [androidCaption(), androidControl()]],
  ] as const) {
    const f = walker([observe([...rows], [controlHost])], literalJudge());
    f.deps.platform = platform;
    const result = await walkBlock(parsePlan(`1. Tap "${CAPTION}"`).blocks![0], f.deps);
    assert.match(
      renderReason(result.failure?.seen ?? '', (text) => text),
      /^TARGET_AMBIGUOUS:/,
    );
    assert.deepEqual(f.actions, []);
    assert.equal(result.failure?.suggestion, idAdvice);
    assert.deepEqual(
      result.rows.at(-1)?.candidateExclusions?.map(({ kind, reason }) => [kind, reason]),
      [['text', 'static-text']],
    );
  }
});

test('D2 unknown Android clickability keeps refusal and the fixed advice without a static-text word', async () => {
  for (const clickable of [undefined, true]) {
    const f = walker(
      [observe([{ ...androidCaption(), clickable }, androidControl()])],
      literalJudge(),
    );
    f.deps.platform = 'android';
    const result = await walkBlock(parsePlan(`1. Tap "${CAPTION}"`).blocks![0], f.deps);
    assert.match(
      renderReason(result.failure?.seen ?? '', (text) => text),
      /^TARGET_AMBIGUOUS:/,
    );
    assert.equal(result.failure?.suggestion, idAdvice);
    assert.equal(
      result.rows.at(-1)?.candidateExclusions?.some(({ reason }) => reason === 'static-text') ??
        false,
      false,
    );
    assert.deepEqual(f.actions, []);
  }
});

test('D3 the ordinary unmatched comma value keeps its refusal and gains the fixed advice', async () => {
  const f = walker([observe([control(FULL)])], literalJudge());
  const result = await walkBlock(a4Block(), f.deps);
  assert.match(
    renderReason(result.failure?.seen ?? '', (text) => text),
    /^TARGET_NOT_FOUND:/,
  );
  assert.equal(result.failure?.suggestion, idAdvice);
  assert.deepEqual(f.actions, []);
});

test('D3b an absent comma-bearing quote keeps its original target-miss advice', async () => {
  for (const [plan, read] of [
    ['1. Tap "Yes, delete"', observe([control('Cancel')])],
    ['1. Tap "Yes, delete"', observe([control('Delete, Yes, Cancel')])],
  ] as const) {
    const f = walker([read], literalJudge());
    const result = await walkBlock(parsePlan(plan).blocks![0], f.deps);
    assert.match(
      renderReason(result.failure?.seen ?? '', (text) => text),
      /^TARGET_NOT_FOUND:/,
    );
    assert.ok(result.failure?.suggestion);
    assert.notEqual(result.failure?.suggestion, idAdvice);
    assert.deepEqual(f.actions, []);
  }
});

test('D4 a launch timeout retains its launch-specific code and advice', async () => {
  const f = walker([observe([control(FULL)])], literalJudge());
  const result = await runPlan([a4Block()], f.deps);
  assert.match(result.failure?.seen ?? '', /^TARGET_NOT_FOUND_AFTER_LAUNCH:/);
  assert.equal(
    result.failure?.suggestion,
    `insert Wait for "${VALUE}" before line 1; the first screen had not rendered it yet`,
  );
  assert.deepEqual(f.actions, []);
});

test('D5 a newer admitted read clears the old exclusion for a reused ref', async () => {
  const initial = observe([
    node('@reused', 'Button', VALUE, 1040, { identifier: 'qa-offscreen' }),
    node('@outside', 'Button', VALUE, 1190, { identifier: 'qa-also-offscreen' }),
  ]);
  const recoveredRead = {
    ...observe([
      aliasControl(),
      node('@reused', 'Button', 'Other action', 350, { identifier: 'qa-other' }),
    ]),
    coverage: { native: 'complete' as const, react: 'complete' as const },
  };
  const f = walker([], literalJudge());
  const reads: string[] = [];
  f.deps.platform = 'ios';
  f.deps.hideDevMenu = async () => assert.fail('the app front has nothing to dismiss');
  f.deps.captureScreen = async (options) => {
    reads.push(options?.platformPresence ? 'presence' : 'ordinary');
    return options?.platformPresence ? recoveredRead : initial;
  };
  const result = await walkBlock(a4Block(), f.deps);
  assert.deepEqual(reads, ['ordinary', 'presence']);
  assert.match(
    renderReason(result.failure?.seen ?? '', (text) => text),
    /^TARGET_NOT_FOUND:/,
  );
  assert.equal(result.failure?.suggestion, idAdvice);
  assert.equal(result.rows.at(-1)?.candidateExclusions, undefined);
  assert.deepEqual(f.actions, []);
});

test('D6 the refusing read keeps its own resolver exclusion beside the fixed advice', async () => {
  const offscreen = node('@offscreen', 'Button', CAPTION, 1040, { identifier: 'qa-offscreen' });
  const f = walker([observe([caption(), control(), offscreen], [controlHost])], literalJudge());
  f.deps.platform = 'ios';
  const result = await walkBlock(parsePlan(`1. Tap "${CAPTION}"`).blocks![0], f.deps);
  assert.match(
    renderReason(result.failure?.seen ?? '', (text) => text),
    /^TARGET_AMBIGUOUS:/,
  );
  assert.equal(result.failure?.suggestion, idAdvice);
  assert.deepEqual(
    result.rows.at(-1)?.candidateExclusions?.map(({ ref, reason }) => [ref, reason]),
    [['@offscreen', 'offscreen-by-frame']],
  );
  assert.deepEqual(f.actions, []);
});

test('P1 the offscreen exact match keeps its baseline scroll and Tap over a visible alias', async () => {
  const f = scrollDevice(
    observe([aliasControl(), exactControl(1040)]),
    observe([aliasControl(), exactControl()]),
  );
  const outcome = await walkBlock(a4Block(), f.deps);
  assert.equal(outcome.block.outcome, 'pass', outcome.failure?.seen);
  assert.deepEqual(f.actions, ['scroll down', 'press @exact']);
  assert.equal(f.afterScrollReads(), 5);
});

test('P3 the existing launch poll finds an exact control after an initial alias-only read', async () => {
  const f = walker([], literalJudge());
  const first = observe([aliasControl()]);
  const later = observe([aliasControl(), exactControl()]);
  let reads = 0;
  f.deps.captureScreen = async () => (++reads === 1 ? first : later);
  const ledger = await runPlan([a4Block()], f.deps);
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
  assert.deepEqual(f.actions, ['press @exact']);
  assert.equal(reads, 3);
});

test('P4 the existing iOS modal read can supply an exact control for an initial miss', async () => {
  const f = walker([], literalJudge());
  f.deps.platform = 'ios';
  const first = { ...observe([aliasControl()]), keyboardVisible: true };
  const later = { ...observe([aliasControl(), exactControl()]), keyboardVisible: false };
  let sawModal = false;
  f.deps.captureScreen = async (options) => {
    if (options?.typography) sawModal = true;
    return sawModal ? later : first;
  };
  f.deps.dismissKeyboard = async () => assert.fail('the exact succeeds on the modal read');
  const outcome = await walkBlock(a4Block(), f.deps);
  assert.equal(outcome.block.outcome, 'pass', outcome.failure?.seen);
  assert.equal(sawModal, true);
  assert.deepEqual(f.actions, ['press @exact']);
});

test('P5 the existing system dialog recovery can supply an exact control after an initial alias', async () => {
  const f = walker([], literalJudge());
  f.deps.platform = 'ios';
  const first = observe([aliasControl()]);
  const app = observe([aliasControl(), exactControl()]);
  const dialog = {
    ...observe([node('@ok', 'Button', 'Allow', 300)]),
    front: 'dialog' as const,
    coverage: { native: 'complete' as const, react: 'complete' as const },
  };
  let dismissed = false;
  f.deps.captureScreen = async (options) =>
    dismissed ? app : options?.platformPresence ? dialog : first;
  f.deps.hideDevMenu = async () => assert.fail('the recovery front is a system dialog');
  f.deps.dialog = async (action, context) => {
    context.authorize();
    f.actions.push(`dialog ${action}`);
    dismissed = true;
    return { ok: true, proven: true };
  };
  const outcome = await walkBlock(a4Block(), f.deps);
  assert.equal(outcome.block.outcome, 'pass', outcome.failure?.seen);
  assert.deepEqual(f.actions, ['dialog dismiss', 'press @exact']);
});

test('P4b the existing missing-target keyboard dismissal can reveal the exact control', async () => {
  const f = walker([], literalJudge());
  f.deps.platform = 'ios';
  const first = { ...observe([aliasControl()]), keyboardVisible: true };
  const later = { ...observe([aliasControl(), exactControl()]), keyboardVisible: false };
  assert.equal(modalCoverDiagnostic(first)?.modalCount, 0);
  assert.equal(modalCoverDiagnostic(first)?.refused, 'modal-count');
  let dismissed = false;
  f.deps.captureScreen = async () => (dismissed ? later : first);
  f.deps.dismissKeyboard = async (context) => {
    context.authorize();
    dismissed = true;
    f.actions.push('dismiss-keyboard');
    return 'js';
  };
  const outcome = await walkBlock(a4Block(), f.deps);
  assert.equal(outcome.block.outcome, 'pass', outcome.failure?.seen);
  assert.deepEqual(f.actions, ['dismiss-keyboard', 'press @exact']);
});

test('P6 the baseline hidden-text recovery binds its control before a visible alias', async () => {
  const quoted = 'Bravo, plan';
  const card = (name: HiddenCardRead) => {
    const base = hiddenCard(name, ({ nodes, nativePresence }) => {
      nodes.push(
        node('@alias', 'Button', 'Other, Bravo, plan', 525, {
          index: nodes.length,
          parentIndex: nodes.findIndex(({ type }) => type === 'Window'),
          identifier: 'qa-a4-alias-with-hidden-card',
        }),
      );
      nativePresence?.nodes.push({ status: 'observed', labelSource: 'direct' });
    });
    const typography = base.reactHostEvidence?.typography;
    for (const host of typography?.nodes ?? []) {
      if (host.text?.kind === 'block' && host.text.content === 'Bravo plan')
        host.text.content = quoted;
    }
    return base;
  };
  const ordinary = card('p1-obs21-ordinary');
  const presence = card('p5-obs22-presence');
  const acted = {
    ...ordinary,
    visibleText: ordinary.visibleText.map((text) => (text === 'Result: none' ? 'Result: B' : text)),
    elements: ordinary.elements.map((element) =>
      element.label === 'Result: none' ? { ...element, label: 'Result: B' } : element,
    ),
  };
  const reads: string[] = [];
  const f = walker([], literalJudge());
  f.deps.platform = 'ios';
  f.deps.hideDevMenu = async () => assert.fail('hidden-text proof must not dismiss anything');
  f.deps.captureScreen = async (options) => {
    reads.push(options?.platformPresence ? 'presence' : 'ordinary');
    return options?.platformPresence ? presence : f.actions.length ? acted : ordinary;
  };
  f.deps.press = async (ref, context) => {
    context.authorize();
    f.actions.push(`press ${ref}`);
    return { ok: true, proven: false, executed: true };
  };
  const outcome = await walkBlock(parsePlan(`1. Tap "${quoted}"`).blocks![0], f.deps);
  assert.equal(outcome.block.outcome, 'pass', outcome.failure?.seen);
  assert.deepEqual(f.actions, ['press @e12']);
  assert.deepEqual(reads, ['ordinary', 'presence', 'ordinary', 'ordinary']);
});

test('P7 the launch poll reveals an offscreen exact control after an alias-only miss', async () => {
  const f = walker([], literalJudge());
  const early = observe([aliasControl()]);
  const hidden = observe([aliasControl(), exactControl(1040)]);
  const reachable = observe([aliasControl(), exactControl()]);
  let reads = 0;
  let scrolled = false;
  f.deps.captureScreen = async () => (++reads === 1 ? early : scrolled ? reachable : hidden);
  f.deps.scroll = async (direction, context) => {
    context.authorize();
    f.actions.push(`scroll ${direction}`);
    scrolled = true;
    return { ok: true, proven: true };
  };
  const ledger = await runPlan([a4Block()], f.deps);
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
  assert.deepEqual(f.actions, ['scroll down', 'press @exact']);
});

test('P8 an alias-only miss leaves the pre-action development error retry first', async () => {
  const f = walker([], literalJudge());
  const initial = observe([aliasControl()]);
  const overlay = {
    ...observe([node('@dismiss', 'Button', 'Dismiss', 720, { identifier: 'redbox-dismiss' })]),
    front: 'dev-redbox' as const,
    devError: { variant: 'redbox' as const, dismissRef: '@dismiss' },
    coverage: { native: 'complete' as const, react: 'complete' as const },
  };
  const later = {
    ...observe([aliasControl(), exactControl()]),
    coverage: { native: 'complete' as const, react: 'complete' as const },
  };
  let dismissed = false;
  f.deps.captureScreen = async (options) =>
    dismissed ? later : options?.platformPresence ? overlay : initial;
  f.deps.hideDevMenu = async () => assert.fail('the RedBox has its own button');
  f.deps.press = async (ref, context) => {
    context.authorize();
    f.actions.push(`press ${ref}`);
    if (ref === '@dismiss') dismissed = true;
    return { ok: true, proven: true };
  };
  const outcome = await walkBlock(a4Block(), f.deps);
  assert.equal(outcome.block.outcome, 'pass', outcome.failure?.seen);
  assert.deepEqual(f.actions, ['press @dismiss', 'press @exact']);
  assert.equal(outcome.rows.filter(({ retryCause }) => retryCause === 'DEV_REDBOX').length, 1);
});

test('P9 login replay and the re-armed poll precede an early span', async () => {
  const f = walker([], literalJudge());
  const start = observe([node('@start', 'Button', 'Start', 120, { identifier: 'qa-start' })]);
  const login = observe([
    node('@signin', 'Button', 'Sign in', 140, { identifier: 'login-screen' }),
    aliasControl(220),
  ]);
  const loading = observe([aliasControl()]);
  const exact = observe([aliasControl(), exactControl()]);
  let now = 0;
  let started = false;
  let signedInAt: number | undefined;
  f.deps.now = () => now;
  f.deps.sleep = async (ms) => {
    now += ms;
  };
  f.deps.captureScreen = async (options) => {
    const screen = !started
      ? start
      : signedInAt === undefined
        ? login
        : now < signedInAt + 2_000
          ? loading
          : exact;
    return options?.platformPresence
      ? { ...screen, coverage: { native: 'complete', react: 'complete' } }
      : screen;
  };
  f.deps.hideDevMenu = async () => assert.fail('there is no development menu');
  f.deps.login = {
    marker: { id: 'login-screen' },
    block: { ...parsePlan('1. Tap "Sign in"').blocks![0], slug: 'login' },
  };
  f.deps.press = async (ref, context) => {
    context.authorize();
    f.actions.push(`press ${ref}`);
    if (ref === '@start') started = true;
    if (ref === '@signin') signedInAt = now;
    return { ok: true, proven: true };
  };
  const ledger = await runPlan(parsePlan(`1. Tap "Start"\n2. Tap "${VALUE}"`).blocks!, f.deps);
  assert.equal(ledger.verdict, 'PASS', JSON.stringify(ledger.failure));
  assert.deepEqual(f.actions, ['press @start', 'press @signin', 'press @exact']);
  assert.ok(
    ledger.steps.some(
      (row) => row.line === 2 && row.block !== 'login' && row.implicitWaitMs === 2_000,
    ),
  );
});

test('P10 mixed caption and control preserve the passing iOS live hit sequence', async () => {
  const initial = {
    ...observe([{ ...caption(), identifier: 'qa-caption' }, control()]),
    nativeGeneration: 7,
  };
  const f = walker([initial], literalJudge());
  f.deps.platform = 'ios';
  f.deps.hitProbe = async (ref) => {
    f.actions.push(`probe ${ref}`);
    return ref === '@caption' ? 'not-hittable' : 'hittable';
  };
  const outcome = await walkBlock(parsePlan(`1. Tap "${CAPTION}"`).blocks![0], f.deps);
  assert.equal(outcome.block.outcome, 'pass', outcome.failure?.seen);
  assert.deepEqual(f.actions, ['probe @caption', 'probe @control', 'press @control']);
});
