import '../../helpers/private-tmp.ts';
// An iOS press whose centre lies in the 48 pt margin above a visible keyboard, with nothing covering
// it, hides the keyboard once and presses; it never sends the clearance scroll.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join as joinPath } from 'node:path';
import { test } from 'node:test';
import { serializeBlock } from '../../../dist/qa/blocks.js';
import { HIDE_SETTLE_MS } from '../../../dist/domain/keyboard-hide.js';
import { AppProcessGoneError, CaptureDeadline, captureScreen } from '../../../dist/qa/capture.js';
import { parsePlan } from '../../../dist/qa/plan.js';
import { routeWalkDiagnostic } from '../../../dist/qa/diagnostics.js';
import { createWriter, parseEnvelope } from '../../../dist/qa/wire.js';
import { ObservedPrivacy } from '../../../dist/qa/privacy.js';
import { coverOwner } from '../../../dist/qa/resolve.js';
import {
  join,
  type NativeNode,
  type ReactHostEvidence,
  type Screen,
} from '../../../dist/qa/screen.js';
import {
  runPlan,
  WAIT_BUDGET_MS,
  walkBlock,
  type ActResult,
  type WalkerDeps,
  type WalkerTimingDiagnostic,
} from '../../../dist/qa/walker.js';
import { choice, scriptedJudge } from './judgment-fixtures.ts';
import { nativeCapture } from './platform-presence-fixtures.ts';

type Rect = NonNullable<NativeNode['rect']>;
const KEYBOARD: Rect = { x: 0, y: 500, width: 400, height: 300 };
// The Number pad form's edge variant: centre 20 pt above the keyboard top, 4 pt overlap.
const EDGE: Rect = { x: 20, y: 456, width: 100, height: 48 };
// Centre 60 pt above the keyboard top, outside the margin.
const ABOVE: Rect = { x: 20, y: 416, width: 100, height: 48 };
// Centre inside the keyboard frame.
const UNDER: Rect = { x: 20, y: 500, width: 100, height: 48 };
// Where the footer lands once the keyboard is hidden.
const FOOTER: Rect = { x: 20, y: 740, width: 100, height: 48 };
const OFF_SCREEN = /stayed off screen after one scroll/;
const MARGIN = /centre lies within 48 pt above the keyboard/;

interface Shape {
  // 'unknown' keeps the keyboard's frame but reports no visibility.
  keyboard?: boolean | 'unknown';
  rect?: Rect;
  // A full-width touchable toolbar outside the target's scroll area, drawn after it: a band cutter.
  overlay?: Rect;
  // The target inside a scroll area (implied by an overlay).
  list?: boolean;
  listRect?: Rect;
  type?: string;
  target?: boolean;
  title?: string;
  android?: boolean;
  keyboardRect?: Rect;
  targetLabel?: string;
  targetValue?: string;
  duplicate?: boolean;
  duplicateIds?: boolean;
  noFrame?: boolean;
  nativeHidden?: boolean;
  higherWindow?: Rect;
  extra?: NativeNode[];
}

function screen({
  keyboard = true,
  rect = EDGE,
  overlay,
  list = !!overlay,
  listRect = { x: 0, y: 100, width: 400, height: 700 },
  type = 'Button',
  target = true,
  title,
  android = false,
  keyboardRect = KEYBOARD,
  targetLabel = 'Continue',
  targetValue,
  duplicate,
  duplicateIds,
  noFrame,
  nativeHidden,
  higherWindow,
  extra = [],
}: Shape = {}): Screen {
  const all: NativeNode[] = [
    { ref: '@app', type: 'Application', rect: { x: 0, y: 0, width: 400, height: 800 } },
    {
      ref: '@window',
      type: 'Window',
      parentIndex: 0,
      rect: { x: 0, y: 0, width: 400, height: 800 },
    },
    // A sibling under the same full-screen window never cuts the band, so a cutter needs its own clip.
    ...(list
      ? [
          {
            ref: '@list',
            type: 'ScrollView',
            parentIndex: 1,
            rect: listRect,
          },
        ]
      : []),
    {
      ref: '@submit',
      type,
      parentIndex: list ? 2 : 1,
      identifier: 'submit',
      label: targetLabel,
      value: targetValue,
      hittable: true,
      rect: noFrame ? undefined : rect,
      visibleToUser: nativeHidden === true ? false : undefined,
    },
    ...(duplicate
      ? [
          {
            ref: '@twin',
            type,
            parentIndex: 1,
            label: targetLabel,
            rect: { ...rect, y: rect.y + 70 },
          },
        ]
      : []),
    ...(duplicateIds
      ? [ABOVE, EDGE].map((frame, i) => ({
          ref: `@alias-${i}`,
          type,
          parentIndex: 1,
          identifier: targetLabel,
          label: `Alias ${i}`,
          rect: frame,
        }))
      : []),
    ...(overlay
      ? [
          {
            ref: '@bar',
            type: 'Button',
            parentIndex: 1,
            identifier: 'bar',
            hittable: true,
            rect: overlay,
          },
        ]
      : []),
    ...(title
      ? [
          {
            ref: '@title',
            type: 'android.widget.TextView',
            parentIndex: 1,
            label: title,
            rect: { x: 20, y: 120, width: 100, height: 48 },
          },
        ]
      : []),
    ...(higherWindow
      ? [{ ref: '@higher', type: 'Window', parentIndex: 0, rect: higherWindow }]
      : []),
    ...extra,
    ...(keyboard !== false
      ? [{ ref: '@keyboard', type: 'Keyboard', parentIndex: 0, rect: keyboardRect }]
      : []),
  ];
  const nodes = all.filter((n) => target || n.ref !== '@submit');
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
        source: android ? 'android-a11y-live' : 'xcui-live',
        nodes: nodes.map((node) =>
          android && node.ref === '@submit' && rect.y >= listRect.y + listRect.height
            ? { status: 'unknown', unknownReason: 'clipped', labelSource: 'direct' }
            : { status: 'observed', labelSource: 'direct' },
        ),
      },
    ),
    keyboardVisible: keyboard === 'unknown' ? undefined : keyboard,
  };
}

interface Submit {
  // The target is a plain native view that only React names, by this role.
  role?: string;
  labelOnly?: boolean;
  rect?: Rect;
}

// A capture whose React hit test runs when it carries native presence: the overlay's host takes the
// touch at the target's centre. An ordinary capture (presence false) carries no presence.
async function hitTested(
  overlay: Rect,
  keyboard = true,
  withPresence = true,
  { role, labelOnly, rect = keyboard ? EDGE : FOOTER }: Submit = {},
): Promise<Screen> {
  const base = nativeCapture();
  base.keyboardVisible = keyboard;
  const presence = (nodeIndex: number) => ({ ...base.nodes[1].presence, nodeIndex });
  const views = [
    { id: labelOnly ? undefined : 'submit', label: 'Continue', rect },
    { id: 'bar', label: 'Bar', rect: overlay },
  ];
  base.nodes = [
    { ...base.nodes[0], rect: { x: 0, y: 0, width: 400, height: 800 } },
    {
      ref: '@e1',
      index: 1,
      depth: 1,
      parentIndex: 0,
      type: 'Window',
      enabled: true,
      hittable: true,
      rect: { x: 0, y: 0, width: 400, height: 800 },
      presence: presence(1),
    },
    ...views.map((view, i) => ({
      ref: `@e${i + 2}`,
      index: i + 2,
      depth: 2,
      parentIndex: 1,
      type: role && view.label === 'Continue' ? 'Other' : 'Button',
      identifier: view.id,
      label: view.label,
      enabled: true,
      hittable: true,
      rect: view.rect,
      presence: presence(i + 2),
    })),
    ...(keyboard
      ? [
          {
            ref: '@e4',
            index: 4,
            depth: 1,
            parentIndex: 0,
            type: 'Keyboard',
            enabled: true,
            rect: KEYBOARD,
            presence: presence(4),
          },
        ]
      : []),
  ] as typeof base.nodes;
  if (!withPresence)
    for (const node of base.nodes) delete (node as { presence?: unknown }).presence;
  base.snapshotVerdict.nodeCount = base.nodes.length;
  const full = { x: 0, y: 0, width: 400, height: 800 };
  const evidence: ReactHostEvidence = {
    complete: true,
    hosts: [
      { role: null, roleSource: 'none', capabilities: {} },
      ...views.map((view, order) => ({
        testID: view.id,
        role: null,
        roleSource: 'none' as const,
        capabilities: { press: true },
        order,
      })),
    ],
    typography: {
      version: 1,
      complete: true,
      durationMs: 1,
      coordinateSpace: 'window-points',
      nodes: [
        {
          hostIndex: 0,
          parentHostIndex: null,
          rootIndex: 0,
          hostType: 'RCTView',
          rect: full,
          text: { kind: 'none' },
        },
        ...views.map((view, i) => ({
          hostIndex: i + 1,
          parentHostIndex: 0,
          rootIndex: 0,
          hostType: 'RCTView',
          rect: view.rect,
          text: { kind: 'none' as const },
        })),
      ],
    },
  };
  if (!withPresence) delete evidence.typography;
  return captureScreen({
    appId: 'com.test',
    native: async () => (withPresence ? base : { ...base, presenceCapture: undefined }),
    react: async () => ({
      interactive: role
        ? [
            {
              role,
              testID: labelOnly ? undefined : 'submit',
              text: 'Continue',
              capabilities: { press: true, fill: false },
            },
          ]
        : [],
      hostEvidence: evidence,
      verdict: { state: 'ok', path: 'interactive', complete: true },
    }),
  });
}

function device(
  first: Screen = screen(),
  after: Screen = screen({ keyboard: false, rect: FOOTER }),
) {
  let current = first;
  let clock = 0;
  const calls: string[] = [];
  const captures: Screen[] = [];
  const events: WalkerTimingDiagnostic[] = [];
  const deps: WalkerDeps = {
    platform: 'ios',
    async captureScreen() {
      calls.push('capture');
      captures.push(current);
      return current;
    },
    async dismissKeyboard(context) {
      context.authorize();
      calls.push('dismiss');
      current = after;
      return 'js';
    },
    async press(ref, context) {
      context.authorize();
      calls.push(`press ${ref}`);
      return { ok: true, proven: true } satisfies ActResult;
    },
    async fill(ref, _text, context) {
      context.authorize();
      calls.push(`fill ${ref}`);
      return { ok: true, proven: true };
    },
    async scroll(_direction, context) {
      context.authorize();
      calls.push('scroll');
      return { ok: true, proven: false };
    },
    async back() {
      calls.push('back');
      throw Error('unexpected back');
    },
    async dialog(_action, context) {
      context.authorize();
      calls.push('dialog');
      return { ok: true, proven: true, executed: true };
    },
    async hideDevMenu() {
      throw Error('unexpected dev menu');
    },
    async screenshot(name) {
      return name;
    },
    now: () => clock,
    async sleep(ms) {
      clock += ms;
    },
    row() {},
    diagnostic: (event) => events.push(event),
  };
  return {
    deps,
    calls,
    captures,
    events,
    show: (s: Screen) => {
      current = s;
    },
  };
}

const count = (f: ReturnType<typeof device>, call: string) =>
  f.calls.filter((c) => c.startsWith(call)).length;
const tap = () => parsePlan('1. Tap "submit"\n').blocks![0];
const seen = (outcome: Awaited<ReturnType<typeof walkBlock>>) =>
  JSON.stringify(outcome.failure?.seen);
const dispatched = (f: ReturnType<typeof device>) =>
  f.events
    .filter((event) => event.stage === 'dispatch' && event.code === 'COMPLETED')
    .map((event) => event.action);

test('T1: keyboard up, centre 20 pt above it, nothing on the band: one dismissal, one press, no scroll', async () => {
  const f = device();
  const outcome = await walkBlock(tap(), f.deps);
  assert.equal(
    outcome.block.outcome,
    'pass',
    JSON.stringify({ failure: outcome.failure, calls: f.calls }),
  );
  assert.equal(count(f, 'scroll'), 0);
  assert.equal(count(f, 'dismiss'), 1);
  assert.deepEqual(
    f.calls.filter((c) => c.startsWith('press')),
    ['press @submit'],
  );
  assert.deepEqual(dispatched(f), ['dismiss-keyboard', 'press']);
  assert.equal(outcome.rows.at(-1)?.keyboardCleared, 'js');
});

test('a label-only button in the margin clears the keyboard and presses without scrolling', async () => {
  const labelOnly = (value: Screen) => {
    for (const element of value.elements) delete element.testID;
    return value;
  };
  const f = device(labelOnly(screen()), labelOnly(screen({ keyboard: false, rect: FOOTER })));
  const outcome = await walkBlock(parsePlan('1. Tap "Continue"\n').blocks![0], f.deps);
  assert.equal(outcome.block.outcome, 'pass', JSON.stringify(outcome.failure));
  assert.equal(count(f, 'dismiss'), 1);
  assert.equal(count(f, 'press'), 1);
  assert.equal(count(f, 'scroll'), 0);
});

test('T2: a real overlay cutting the band keeps the clearance scroll and its refusal', async () => {
  const f = device(screen({ overlay: { x: 0, y: 440, width: 400, height: 60 } }));
  const outcome = await walkBlock(tap(), f.deps);
  assert.equal(outcome.block.outcome, 'fail');
  const covered = f.events.find((event) => event.code === 'CENTRE_COVERED');
  assert.equal(
    covered?.clearanceDiagnostic?.predicate?.cutter?.ref,
    '@bar',
    JSON.stringify(covered),
  );
  assert.equal(count(f, 'dismiss'), 0);
  assert.equal(count(f, 'scroll'), 1);
  assert.equal(count(f, 'press'), 0);
  assert.match(seen(outcome), OFF_SCREEN);
});

// A bar that starts inside the margin: it cuts no band edge, only the hit test can name it.
const INNER_BAR: Rect = { x: 0, y: 470, width: 400, height: 30 };

// Serves the capture mode the walker asks for; the keyboard is up until the first dismissal.
function modeAware(
  f: ReturnType<typeof device>,
  late = false,
  bar = INNER_BAR,
  submit?: (keyboard: boolean) => Submit,
): boolean[] {
  const modes: boolean[] = [];
  f.deps.captureScreen = async (options) => {
    f.calls.push('capture');
    const presence = options?.platformPresence === true;
    modes.push(presence);
    const keyboard = count(f, 'dismiss') === 0;
    const s = await hitTested(bar, keyboard, presence, submit?.(keyboard));
    if (presence && late) {
      s.coverage = { ...s.coverage!, native: 'incomplete' };
      s.captureCoverage = { ...(s.captureCoverage ?? s.coverage), native: 'incomplete' };
    }
    return s;
  };
  return modes;
}

test('T2b: an ordinary capture names no cover for a bar inside the margin; a presence capture names it', async () => {
  for (const [presence, expected] of [
    [false, 'no-native-presence'],
    [true, 'owner:bar'],
  ] as const) {
    const s = await hitTested(INNER_BAR, true, presence);
    const cover = coverOwner(s.elements.find((e) => e.testID === 'submit')!, s);
    assert.equal('gap' in cover ? cover.gap : `owner:${cover.owner.testID}`, expected);
  }
});

test('T2b: the one presence recapture names the bar: no clearance, the clearance scroll as today', async () => {
  const f = device();
  const modes = modeAware(f);
  const outcome = await walkBlock(tap(), f.deps);
  assert.equal(outcome.block.outcome, 'fail');
  assert.equal(modes.filter(Boolean).length, 2);
  assert.equal(count(f, 'dismiss'), 0);
  assert.equal(count(f, 'scroll'), 1);
  assert.equal(count(f, 'press'), 0);
  assert.match(seen(outcome), OFF_SCREEN);
});

for (const [labelOnly, before, after, sent] of [
  [false, 'button', 'button', ['scroll', 'press']],
  [false, 'button', 'link', ['scroll']],
  [true, 'button', 'button', ['scroll', 'press']],
  [true, 'button', 'link', ['scroll']],
  // Without a testID only a button is found again.
  [true, 'link', 'link', ['scroll']],
] as const) {
  test(`T2b: a ${before} only React names, ${labelOnly ? 'without' : 'with'} a testID, that the scroll clears as a ${after}: ${sent.join(', ')}`, async () => {
    const f = device();
    modeAware(f, false, INNER_BAR, () =>
      count(f, 'scroll')
        ? { role: after, labelOnly, rect: ABOVE }
        : { role: before, labelOnly, rect: EDGE },
    );
    const step = parsePlan(`1. Tap "${labelOnly ? 'Continue' : 'submit'}"\n`).blocks![0];
    const outcome = await walkBlock(step, f.deps);
    assert.deepEqual(dispatched(f), sent, JSON.stringify({ calls: f.calls, seen: seen(outcome) }));
    assert.equal(outcome.block.outcome, sent.length === 2 ? 'pass' : 'fail');
  });
}

test('T1: on real capture modes, the recapture proves nothing covers the centre: clearance, one press', async () => {
  const f = device();
  const modes = modeAware(f, false, { x: 0, y: 100, width: 400, height: 40 });
  const outcome = await walkBlock(tap(), f.deps);
  assert.equal(
    outcome.block.outcome,
    'pass',
    JSON.stringify({ calls: f.calls, seen: seen(outcome) }),
  );
  assert.equal(modes.filter(Boolean).length, 1, JSON.stringify(modes));
  assert.equal(count(f, 'dismiss'), 1);
  assert.equal(count(f, 'scroll'), 0);
  assert.equal(count(f, 'press'), 1);
});

test('a button only React names keeps its identity across both kinds of read: clearance, one press', async () => {
  const f = device();
  modeAware(f, false, { x: 0, y: 100, width: 400, height: 40 }, () => ({ role: 'button' }));
  const outcome = await walkBlock(tap(), f.deps);
  assert.equal(
    outcome.block.outcome,
    'pass',
    JSON.stringify({ calls: f.calls, seen: seen(outcome) }),
  );
  assert.deepEqual(dispatched(f), ['dismiss-keyboard', 'press']);
});

test('a target that comes back from the clearance as another control is refused with no press', async () => {
  const f = device();
  modeAware(f, false, { x: 0, y: 100, width: 400, height: 40 }, (keyboard) => ({
    role: keyboard ? 'button' : 'link',
  }));
  const outcome = await walkBlock(tap(), f.deps);
  assert.equal(outcome.block.outcome, 'fail');
  assert.deepEqual(dispatched(f), ['dismiss-keyboard']);
  assert.match(seen(outcome), /did not settle across 4 captures/);
});

test('T2b: a late presence recapture still clears the keyboard, then presses once', async () => {
  const f = device();
  const modes = modeAware(f, true);
  const outcome = await walkBlock(tap(), f.deps);
  assert.equal(
    outcome.block.outcome,
    'pass',
    JSON.stringify({ calls: f.calls, seen: seen(outcome) }),
  );
  assert.equal(modes.filter(Boolean).length, 1, JSON.stringify(modes));
  assert.equal(count(f, 'dismiss'), 1);
  assert.equal(count(f, 'scroll'), 0);
  assert.equal(count(f, 'press'), 1);
});

test('an app restart seen by the presence recapture ends the step before any keyboard clearance', async () => {
  const f = device();
  const modes = modeAware(f);
  const capture = f.deps.captureScreen;
  f.deps.captureScreen = async (options) => {
    // From the presence recapture on, the app's process is gone.
    if (options?.platformPresence || modes.some(Boolean)) {
      if (options?.platformPresence) modes.push(true);
      throw new AppProcessGoneError();
    }
    return capture(options);
  };
  const outcome = await walkBlock(tap(), f.deps);
  assert.equal(outcome.block.outcome, 'fail');
  assert.equal(modes.filter(Boolean).length, 1, JSON.stringify(modes));
  assert.equal(count(f, 'dismiss'), 0, JSON.stringify(f.calls));
  assert.equal(count(f, 'press'), 0);
  assert.equal(count(f, 'scroll'), 0);
  assert.match(seen(outcome), /APP_PROCESS_CHANGED/);
});

for (const incomplete of [false, true]) {
  test(`an 11-second ${incomplete ? 'incomplete' : 'successful'} presence read preserves the clearance`, async () => {
    const f = device();
    const modes = modeAware(f, incomplete, { x: 0, y: 100, width: 400, height: 40 });
    const capture = f.deps.captureScreen;
    f.deps.captureScreen = async (options) => {
      if (options?.platformPresence) await f.deps.sleep(11_000);
      return capture(options);
    };
    const outcome = await walkBlock(tap(), f.deps);
    assert.equal(outcome.block.outcome, 'pass', seen(outcome));
    assert.equal(modes.filter(Boolean).length, 1);
    assert.equal(count(f, 'dismiss'), 1);
    assert.equal(count(f, 'scroll'), 0);
    assert.equal(count(f, 'press'), 1);
  });
}

for (const [name, recaptured] of [
  ['above the margin', screen({ rect: ABOVE })],
  ['keyboard hidden', screen({ keyboard: false, rect: FOOTER })],
] as const) {
  test(`a slow presence read rechecks eligibility: ${name}`, async () => {
    const f = device();
    modeAware(f, false, { x: 0, y: 100, width: 400, height: 40 });
    const capture = f.deps.captureScreen;
    f.deps.captureScreen = async (options) => {
      if (!options?.platformPresence) return capture(options);
      await f.deps.sleep(11_000);
      f.deps.captureScreen = async () => recaptured;
      return recaptured;
    };
    const outcome = await walkBlock(tap(), f.deps);
    assert.equal(outcome.block.outcome, 'pass', seen(outcome));
    assert.equal(count(f, 'dismiss'), 0);
    assert.equal(count(f, 'scroll'), 0);
    assert.equal(count(f, 'press'), 1);
  });
}

test('blur moves the target below the viewport: refuse without scrolling or pressing', async () => {
  const f = device(screen(), screen({ keyboard: false, rect: { ...FOOTER, y: 820 } }));
  const outcome = await walkBlock(tap(), f.deps);
  assert.equal(outcome.block.outcome, 'fail', seen(outcome));
  assert.equal(count(f, 'dismiss'), 1);
  assert.equal(count(f, 'scroll'), 0);
  assert.equal(count(f, 'press'), 0);
  assert.match(seen(outcome), /keyboard clearance.*moved out of reach.*keyboard was hidden/);
});

test('native occlusion after margin clearance refuses without a recovery scroll', async () => {
  const f = device();
  f.deps.press = async (_ref, context) => {
    context.authorize();
    return { ok: false, mutation: 'none', error: 'FOCUS_TARGET_OCCLUDED: covered' };
  };
  const outcome = await walkBlock(tap(), f.deps);
  assert.equal(outcome.block.outcome, 'fail', seen(outcome));
  assert.equal(count(f, 'dismiss'), 1);
  assert.equal(count(f, 'scroll'), 0);
  assert.match(seen(outcome), /keyboard clearance.*moved out of reach.*keyboard was hidden/);
});

test('T3: centre 60 pt above the keyboard is pressed plainly, with no clearance', async () => {
  const f = device(screen({ rect: ABOVE }));
  const outcome = await walkBlock(tap(), f.deps);
  assert.equal(outcome.block.outcome, 'pass', JSON.stringify(outcome.failure));
  assert.equal(count(f, 'dismiss'), 0);
  assert.equal(count(f, 'scroll'), 0);
  assert.equal(count(f, 'press'), 1);
});

// Section 6: a button fully under the keyboard on a form whose scroll does not move it.
const COVERED = /centre lies inside the keyboard's frame after one scroll/;

for (const list of [false, true]) {
  test(`${list ? 'V1' : 'V2'}: centre inside the keyboard${list ? ' in a scroll area that does not move it' : ', no scroll area'}: one scroll, one clearance, one press`, async () => {
    const f = device(
      screen({ rect: UNDER, list }),
      screen({ keyboard: false, rect: FOOTER, list }),
    );
    const outcome = await walkBlock(tap(), f.deps);
    assert.equal(
      outcome.block.outcome,
      'pass',
      JSON.stringify({ calls: f.calls, seen: seen(outcome) }),
    );
    assert.deepEqual(dispatched(f), ['scroll', 'dismiss-keyboard', 'press']);
    assert.equal(outcome.rows.at(-1)?.keyboardCleared, 'js');
  });
}

for (const keyboard of [true, false]) {
  test(`a refused short-band drag with the keyboard ${keyboard ? 'visible clears it and presses' : 'hidden keeps the refusal'}`, async () => {
    const before = screen({
      rect: keyboard ? UNDER : { ...UNDER, y: 820 },
      list: true,
      keyboard,
      listRect: { x: 0, y: 410, width: 400, height: 390 },
    });
    const f = device(before);
    f.deps.scroll = async () => {
      f.calls.push('scroll');
      return { ok: false, mutation: 'none', error: 'SCROLL_BAND_TOO_SMALL' };
    };
    const outcome = await walkBlock(tap(), f.deps);
    assert.equal(outcome.block.outcome, keyboard ? 'pass' : 'fail', seen(outcome));
    assert.equal(count(f, 'scroll'), 1);
    assert.equal(count(f, 'dismiss'), keyboard ? 1 : 0);
    assert.equal(count(f, 'press'), keyboard ? 1 : 0);
    if (keyboard) assert.deepEqual(dispatched(f), ['scroll', 'dismiss-keyboard', 'press']);
    else assert.match(seen(outcome), /SCROLL_BAND_TOO_SMALL/);
  });
}

test('V3: a scroll that lifts the target clear keeps today: one scroll, no clearance, one press', async () => {
  const f = device(screen({ rect: UNDER, list: true }));
  const scroll = f.deps.scroll;
  f.deps.scroll = async (direction, context) => {
    const act = await scroll(direction, context);
    f.show(screen({ rect: ABOVE, list: true }));
    return act;
  };
  const outcome = await walkBlock(tap(), f.deps);
  assert.equal(outcome.block.outcome, 'pass', seen(outcome));
  assert.equal(count(f, 'scroll'), 1);
  assert.equal(count(f, 'dismiss'), 0);
  assert.equal(count(f, 'press'), 1);
});

for (const [name, after] of [
  ['stays visible', screen({ rect: UNDER })],
  ['is unknown', screen({ rect: UNDER, keyboard: 'unknown' })],
] as const) {
  test(`V4: a keyboard that ${name} after the covered clearance ends the step naming it`, async () => {
    const f = device(screen({ rect: UNDER }), after);
    const outcome = await walkBlock(tap(), f.deps);
    assert.equal(outcome.block.outcome, 'fail');
    assert.equal(count(f, 'scroll'), 1);
    assert.equal(count(f, 'dismiss'), 1);
    assert.equal(count(f, 'press'), 0);
    assert.match(seen(outcome), COVERED);
    assert.match(seen(outcome), /keyboard did not hide after one clearance.*no second scroll/);
  });
}

test('V4: with the clearance already spent on this step, the covered refusal names it', async () => {
  const f = device();
  spendAllowance(f, screen({ rect: UNDER }));
  const outcome = await walkBlock(tap(), f.deps);
  assert.equal(outcome.block.outcome, 'fail');
  assert.equal(count(f, 'dismiss'), 1, JSON.stringify({ calls: f.calls, seen: seen(outcome) }));
  assert.equal(count(f, 'scroll'), 1);
  assert.equal(count(f, 'press'), 0);
  assert.match(seen(outcome), COVERED);
  assert.match(seen(outcome), /already used on this step/);
});

for (const rect of [EDGE, UNDER]) {
  for (const hittable of [true, false]) {
    test(`${rect === EDGE ? 'margin' : 'covered'} clearance with an inferred overlay: live hit ${hittable ? 'proves' : 'refuses'} the press`, async () => {
      const bar = { x: 0, y: 700, width: 400, height: 100 };
      const f = device(
        screen({ rect, list: true }),
        screen({ keyboard: false, rect: FOOTER, overlay: bar }),
      );
      const options: unknown[] = [];
      const press = f.deps.press;
      f.deps.press = async (ref, context, opts) => {
        options.push(opts);
        return hittable
          ? press(ref, context, opts)
          : { ok: false, mutation: 'none', error: 'LIVE_HIT_UNPROVEN: covered' };
      };
      const outcome = await walkBlock(tap(), f.deps);
      assert.equal(outcome.block.outcome, hittable ? 'pass' : 'fail', seen(outcome));
      assert.equal(count(f, 'scroll'), rect === UNDER ? 1 : 0);
      assert.equal(count(f, 'dismiss'), 1);
      assert.equal(count(f, 'press'), hittable ? 1 : 0);
      assert.deepEqual(options, [{ requireLiveHit: true }]);
      if (!hittable)
        assert.match(seen(outcome), /live hit read refused the press.*no tap was performed/);
    });
  }

  test(`${rect === EDGE ? 'margin' : 'covered'} clearance with a named cover refuses without pressing`, async () => {
    const after = await hitTested({ x: 0, y: 700, width: 400, height: 100 }, false);
    const target = after.elements.find((element) => element.testID === 'submit')!;
    const cover = coverOwner(target, after);
    assert.ok('owner' in cover);
    assert.equal(cover.owner.testID, 'bar');
    const f = device(screen({ rect, list: true }), after);
    const outcome = await walkBlock(tap(), f.deps);
    assert.equal(outcome.block.outcome, 'fail', seen(outcome));
    assert.equal(count(f, 'dismiss'), 1);
    assert.equal(count(f, 'scroll'), rect === UNDER ? 1 : 0);
    assert.equal(count(f, 'press'), 0);
    assert.match(seen(outcome), /covered by .* at 0,700,400,100/);
  });

  test(`${rect === EDGE ? 'margin' : 'covered'} clearance cannot press a target that loses its label and testID`, async () => {
    const after = screen({
      keyboard: false,
      rect: FOOTER,
      overlay: { x: 0, y: 700, width: 400, height: 100 },
    });
    const target = after.elements.find((element) => element.testID === 'submit')!;
    delete target.testID;
    delete target.label;
    const f = device(screen({ rect, list: true }), after);
    const outcome = await walkBlock(tap(), f.deps);
    assert.equal(outcome.block.outcome, 'fail', seen(outcome));
    assert.equal(count(f, 'dismiss'), 1);
    assert.equal(count(f, 'scroll'), rect === UNDER ? 1 : 0);
    assert.equal(count(f, 'press'), 0);
  });
}

test('V5: a target moved below its viewport by the covered clearance refuses with no second scroll', async () => {
  const f = device(
    screen({ rect: UNDER }),
    screen({ keyboard: false, rect: { ...FOOTER, y: 820 } }),
  );
  const outcome = await walkBlock(tap(), f.deps);
  assert.equal(outcome.block.outcome, 'fail');
  assert.equal(count(f, 'scroll'), 1);
  assert.equal(count(f, 'dismiss'), 1);
  assert.equal(count(f, 'press'), 0);
});

for (const shape of ['android', 'fill', 'no keyboard guard'] as const) {
  test(`V5: ${shape} with the centre inside the keyboard keeps today: one scroll, then the refusal`, async () => {
    const f = device(screen({ rect: UNDER, type: shape === 'fill' ? 'TextField' : 'Button' }));
    if (shape === 'android') f.deps.platform = 'android';
    if (shape === 'no keyboard guard') delete f.deps.dismissKeyboard;
    const plan = shape === 'fill' ? parsePlan('1. Fill "submit" with "1"\n').blocks![0] : tap();
    const outcome = await walkBlock(plan, f.deps);
    assert.equal(outcome.block.outcome, 'fail');
    assert.equal(count(f, 'dismiss'), 0);
    assert.equal(count(f, 'scroll'), 1);
    if (shape === 'android') assert.match(seen(outcome), /covered by keyboard/);
    else assert.doesNotMatch(seen(outcome), COVERED);
  });
}

for (const [name, after] of [
  ['stays visible', screen()],
  ['is unknown', screen({ keyboard: 'unknown' })],
] as const) {
  test(`T4: a keyboard that ${name} after the clearance ends the step naming it, with no scroll or press`, async () => {
    const f = device(screen(), after);
    const outcome = await walkBlock(tap(), f.deps);
    assert.equal(outcome.block.outcome, 'fail');
    assert.equal(count(f, 'dismiss'), 1);
    assert.equal(count(f, 'scroll'), 0);
    assert.equal(count(f, 'press'), 0);
    assert.match(seen(outcome), MARGIN);
    assert.match(seen(outcome), /keyboard did not hide/);
  });
}

test('T4: a clearance that sends nothing ends the step naming the keyboard', async () => {
  const f = device();
  f.deps.dismissKeyboard = async (context) => {
    context.authorize();
    f.calls.push('dismiss');
    f.show(screen({ keyboard: false, rect: FOOTER }));
    return 'none';
  };
  const outcome = await walkBlock(tap(), f.deps);
  assert.equal(outcome.block.outcome, 'fail');
  assert.equal(count(f, 'scroll'), 0);
  assert.equal(count(f, 'press'), 0);
  assert.match(seen(outcome), MARGIN);
  assert.match(seen(outcome), /keyboard clearance sent nothing/);
});

// An absent target spends the allowance; a dialog then interrupts and the retry shows `then`.
function spendAllowance(f: ReturnType<typeof device>, then: Screen) {
  const absent = { ...screen({ keyboard: false, target: false }), keyboardVisible: true };
  f.show(absent);
  f.deps.dismissKeyboard = async (context) => {
    context.authorize();
    f.calls.push('dismiss');
    f.show({ ...absent, keyboardVisible: false });
    return 'js';
  };
  const capture = f.deps.captureScreen;
  f.deps.captureScreen = async (options) => {
    if (options?.platformPresence && count(f, 'dismiss') && !f.calls.includes('dialog'))
      f.show({ ...screen({ keyboard: false }), front: 'dialog' });
    return capture(options);
  };
  const dialog = f.deps.dialog;
  f.deps.dialog = async (action, context) => {
    const act = await dialog(action, context);
    f.show(then);
    return act;
  };
}

test('T4: with the clearance already spent on this step, the refusal names the margin; no second clearance', async () => {
  const f = device();
  spendAllowance(f, screen());
  const outcome = await walkBlock(tap(), f.deps);
  assert.equal(outcome.block.outcome, 'fail');
  assert.ok(
    outcome.rows.some((row) => row.outcome === 'retry'),
    JSON.stringify(f.calls),
  );
  assert.equal(count(f, 'dismiss'), 1, JSON.stringify({ calls: f.calls, seen: seen(outcome) }));
  assert.equal(count(f, 'scroll'), 0);
  assert.equal(count(f, 'press'), 0);
  assert.match(seen(outcome), MARGIN);
  assert.match(seen(outcome), /already used on this step/);
});

test('dialog recovery after margin clearance preserves the step-wide scroll prohibition', async () => {
  const f = device();
  const capture = f.deps.captureScreen;
  let afterDismissCaptures = 0;
  f.deps.captureScreen = async (options) => {
    if (count(f, 'dismiss') && !f.calls.includes('dialog') && ++afterDismissCaptures >= 3)
      f.show({ ...screen({ keyboard: false, target: false }), front: 'dialog' });
    return capture(options);
  };
  const press = f.deps.press;
  f.deps.press = async (ref, context, options) => {
    await f.deps.sleep(11_000);
    return press(ref, context, options);
  };
  const dialog = f.deps.dialog;
  f.deps.dialog = async (action, context) => {
    const act = await dialog(action, context);
    f.show(screen({ keyboard: false, rect: { ...FOOTER, y: 820 } }));
    return act;
  };
  const outcome = await walkBlock(tap(), f.deps);
  assert.equal(outcome.block.outcome, 'fail', JSON.stringify({ calls: f.calls, outcome }));
  assert.ok(
    outcome.rows.some((row) => row.outcome === 'retry'),
    JSON.stringify(f.calls),
  );
  assert.equal(count(f, 'dialog'), 1);
  assert.equal(count(f, 'dismiss'), 1);
  assert.equal(count(f, 'scroll'), 0);
  assert.equal(count(f, 'press'), 0);
  assert.match(seen(outcome), /keyboard clearance.*moved out of reach.*keyboard was hidden/);
});

test('T5: a Fill with its centre in the margin keeps the clearance scroll', async () => {
  const f = device(screen({ type: 'TextField' }));
  const outcome = await walkBlock(parsePlan('1. Fill "submit" with "1"\n').blocks![0], f.deps);
  assert.equal(outcome.block.outcome, 'fail');
  assert.equal(count(f, 'dismiss'), 0);
  assert.equal(count(f, 'scroll'), 1);
  assert.equal(count(f, 'fill'), 0);
});

for (const shape of ['android', 'no keyboard guard'] as const) {
  test(`T5: ${shape} keeps the clearance scroll`, async () => {
    const f = device();
    if (shape === 'android') f.deps.platform = 'android';
    else delete f.deps.dismissKeyboard;
    const outcome = await walkBlock(tap(), f.deps);
    assert.equal(outcome.block.outcome, 'fail');
    assert.equal(count(f, 'dismiss'), 0);
    assert.equal(count(f, 'scroll'), 1);
    assert.equal(count(f, 'press'), 0);
    assert.doesNotMatch(seen(outcome), MARGIN);
  });
}

test('T5: a hidden keyboard presses the target plainly', async () => {
  const f = device(screen({ keyboard: false }));
  const outcome = await walkBlock(tap(), f.deps);
  assert.equal(outcome.block.outcome, 'pass', JSON.stringify(outcome.failure));
  assert.equal(count(f, 'dismiss'), 0);
  assert.equal(count(f, 'scroll'), 0);
  assert.equal(count(f, 'press'), 1);
});

for (const scrollSucceeds of [true, false]) {
  test(`AI-796 C0 Fill names the deciding Android keyboard cover after a ${scrollSucceeds ? 'sent' : 'refused'} scroll`, async () => {
    const f = device(screen({ rect: UNDER, type: 'android.widget.EditText' }));
    f.deps.platform = 'android';
    if (!scrollSucceeds)
      f.deps.scroll = async () => {
        f.calls.push('scroll');
        return { ok: false, proven: false, mutation: 'none' };
      };
    const lines: string[] = [];
    const writer = createWriter((line) => lines.push(line), 'check-1');
    const observe = f.deps.diagnostic!;
    f.deps.diagnostic = (event) => {
      observe(event);
      routeWalkDiagnostic(event, false, writer.diagnostic, () => {});
    };
    const result = await walkBlock(parsePlan('1. Fill "submit" with "1"\n').blocks![0], f.deps);
    assert.equal(result.block.outcome, 'fail');
    assert.match(seen(result), /covered by keyboard/);
    assert.doesNotMatch(seen(result), /no cover named/);
    assert.equal(
      result.failure?.suggestion,
      'Dismiss the keyboard with an in-app control before this step, or make the target accessible above it.',
    );
    assert.equal(count(f, 'scroll'), 1);
    assert.equal(count(f, 'dismiss'), 0);
    assert.equal(count(f, 'fill'), 0);
    const decision = f.events.find((event) => event.code === 'CENTRE_COVERED');
    assert.equal(decision?.clearanceDiagnostic?.predicate?.branch, 'keyboard');
    assert.equal(decision?.clearanceDiagnostic?.predicate?.centreInsideKeyboard, true);
    assert.ok(
      lines.some((line) => {
        const event = parseEnvelope(line)?.payload as Record<string, unknown> | undefined;
        return (
          event?.code === 'CENTRE_COVERED' &&
          event?.branch === 'keyboard' &&
          event?.keyboardVisible === true &&
          event?.centreInsideKeyboard === true &&
          event?.viewportOutside === false
        );
      }),
      JSON.stringify(lines),
    );
  });
}

function androidDevice(first: Screen, proof?: Screen) {
  const f = device(first, proof);
  f.deps.platform = 'android';
  f.deps.dismissAndroidKeyboard = async (context) => {
    f.calls.push('helper');
    await f.deps.dismissKeyboard!(context);
    return 'js';
  };
  return f;
}

function androidActions(f: ReturnType<typeof androidDevice>) {
  return {
    scrolls: count(f, 'scroll'),
    helpers: count(f, 'helper'),
    blurs: count(f, 'dismiss'),
    presses: count(f, 'press'),
    backs: count(f, 'back'),
  };
}

function expectAndroidProofPress(f: ReturnType<typeof androidDevice>, proof: Screen) {
  const target = proof.elements.find((node) => node.testID === 'submit')!;
  target.ref = '@proof-submit';
  const press = f.deps.press;
  f.deps.press = (ref, context, options) => {
    assert.equal(ref, target.ref);
    assert.deepEqual(f.calls.slice(f.calls.lastIndexOf('dismiss') + 1), ['capture']);
    assert.equal(f.captures.at(-1), proof);
    assert.deepEqual(options, { deferKeyboardDismissal: true, requireExactAndroid: true });
    return press(ref, context, options);
  };
}

for (const shape of ['eligible', 'no hook', 'no identifier', 'no type', 'React-only'] as const) {
  const row = shape === 'eligible' ? 'F1' : 'F2';
  test(`${row}: Android scroll exposes the target with the keyboard still shown (${shape})`, async () => {
    const first = screen({ rect: UNDER, list: true, ...(shape === 'no type' ? { type: '' } : {}) });
    const clear = screen({ rect: ABOVE, list: true });
    const original = first.elements.find((node) => node.testID === 'submit')!;
    const exposed = clear.elements.find((node) => node.testID === 'submit')!;
    if (shape === 'no identifier') {
      delete original.testID;
      delete exposed.testID;
    }
    if (shape === 'no type') original.kind = 'button';
    if (shape === 'React-only') original.ref = 'react:submit';
    const f = androidDevice(first, screen({ keyboard: false, title: 'Validation changed' }));
    if (shape === 'no hook') delete f.deps.dismissAndroidKeyboard;
    const scroll = f.deps.scroll;
    f.deps.scroll = async (direction, context, distance) => {
      assert.ok(distance !== undefined && distance > 0, 'start on the keyboard clearance route');
      const result = await scroll(direction, context);
      f.show(clear);
      return result;
    };
    const press = f.deps.press;
    f.deps.press = (ref, context, options) => {
      assert.equal(options?.requireExactAndroid, undefined);
      assert.equal(f.captures.at(-1), clear);
      assert.equal(clear.keyboardVisible, true);
      return press(ref, context, options);
    };
    const plan = shape === 'no identifier' ? parsePlan('1. Tap "Continue"\n').blocks![0] : tap();
    const result = await walkBlock(plan, f.deps);
    assert.deepEqual(androidActions(f), { scrolls: 1, helpers: 0, blurs: 0, presses: 1, backs: 0 });
    assert.equal(result.block.outcome, 'pass', seen(result));
    assert.equal(result.rows.at(-1)?.keyboardCleared, undefined);
  });
}

const MOVED_UNDER = { ...UNDER, y: 530 };
const KNOWN_NOT_PERFORMED = { ok: false, proven: false, mutation: 'none' } satisfies ActResult;
const POSSIBLY_PERFORMED = { ok: false, proven: false, mutation: 'possible' } satisfies ActResult;
const ANDROID_COVER_REFUSAL = /stayed off screen after one scroll; covered by keyboard/;
const ANDROID_COVER_SUGGESTION =
  'Dismiss the keyboard with an in-app control before this step, or make the target accessible above it.';

for (const [row, mutation] of [
  ['F3: moving scroll still leaves the target under the keyboard', undefined],
  ['F4: scroll known not performed leaves the same target under the keyboard', 'none'],
] as const) {
  test(row, async () => {
    const proof = screen({ keyboard: false, rect: FOOTER, list: true });
    const f = androidDevice(screen({ rect: UNDER, list: true }), proof);
    const scroll = f.deps.scroll;
    f.deps.scroll = async (direction, context) => {
      if (mutation === 'none') {
        f.calls.push('scroll');
        return KNOWN_NOT_PERFORMED;
      }
      const result = await scroll(direction, context);
      f.show(screen({ rect: MOVED_UNDER, list: true }));
      return result;
    };
    expectAndroidProofPress(f, proof);
    const result = await walkBlock(tap(), f.deps);
    assert.equal(result.block.outcome, 'pass', seen(result));
    assert.deepEqual(androidActions(f), { scrolls: 1, helpers: 1, blurs: 1, presses: 1, backs: 0 });
    assert.equal(result.rows.at(-1)?.keyboardCleared, 'js');
  });
}

test('F4n: a possibly performed scroll keeps the ordinary refusal', async () => {
  const f = androidDevice(screen({ rect: UNDER, list: true }));
  f.deps.scroll = async (_direction, context) => {
    context.authorize();
    f.calls.push('scroll');
    return POSSIBLY_PERFORMED;
  };
  const result = await walkBlock(tap(), f.deps);
  assert.equal(result.block.outcome, 'fail');
  assert.match(seen(result), ANDROID_COVER_REFUSAL);
  assert.deepEqual(androidActions(f), { scrolls: 1, helpers: 0, blurs: 0, presses: 0, backs: 0 });
});

test('F4s: a refused scroll cannot use a stale keyboard cover', async () => {
  const first = screen({ rect: UNDER, list: true });
  const clear = screen({ rect: { ...UNDER, y: 465 }, list: true });
  const twin = { ...clear.elements.find((node) => node.testID === 'submit')!, ref: '@twin' };
  const ambiguous = { ...clear, elements: [...clear.elements, twin] };
  const f = androidDevice(first);
  f.deps.scroll = async () => {
    f.calls.push('scroll');
    f.show(ambiguous);
    return KNOWN_NOT_PERFORMED;
  };
  const capture = f.deps.captureScreen;
  f.deps.captureScreen = async (options) => {
    const result = await capture(options);
    if (result === ambiguous) f.show(clear);
    return result;
  };
  const result = await walkBlock(tap(), f.deps);
  assert.equal(result.block.outcome, 'fail');
  assert.match(seen(result), ANDROID_COVER_REFUSAL);
  assert.deepEqual(f.captures.slice(-2), [ambiguous, clear]);
  assert.deepEqual(androidActions(f), { scrolls: 1, helpers: 0, blurs: 0, presses: 0, backs: 0 });
});

for (const state of ['covered by another view', 'outside the viewport'] as const) {
  test(`F5: the proof target is ${state} after blur`, async () => {
    const overlay =
      state === 'covered by another view' ? { x: 0, y: 700, width: 400, height: 100 } : undefined;
    const first = screen({ rect: UNDER, list: true, overlay });
    const proof = screen({
      keyboard: false,
      rect: overlay ? FOOTER : { ...FOOTER, y: 820 },
      list: true,
      overlay,
    });
    const f = androidDevice(first, proof);
    const scroll = f.deps.scroll;
    f.deps.scroll = async (direction, context) => {
      const result = await scroll(direction, context);
      f.show(screen({ rect: MOVED_UNDER, list: true, overlay }));
      return result;
    };
    const result = await walkBlock(tap(), f.deps);
    assert.equal(result.block.outcome, 'fail');
    assert.ok(f.captures.includes(proof));
    assert.deepEqual(androidActions(f), { scrolls: 1, helpers: 1, blurs: 1, presses: 0, backs: 0 });
    assert.match(seen(result), /target moved out of reach after the keyboard was hidden/);
  });
}

for (const state of ['no focus', 'no hook', 'no focus after known-unsent scroll'] as const) {
  test(`F6: ${state} keeps the after-scroll keyboard wording`, async () => {
    const f = androidDevice(screen({ rect: UNDER, list: true }));
    const unsent = state === 'no focus after known-unsent scroll';
    if (state === 'no hook') delete f.deps.dismissAndroidKeyboard;
    else {
      f.deps.dismissAndroidKeyboard = async () => {
        f.calls.push('helper');
        return 'none';
      };
    }
    const scroll = f.deps.scroll;
    f.deps.scroll = async (direction, context) => {
      if (unsent) {
        f.calls.push('scroll');
        return KNOWN_NOT_PERFORMED;
      }
      const result = await scroll(direction, context);
      f.show(screen({ rect: MOVED_UNDER, list: true }));
      return result;
    };
    const result = await walkBlock(tap(), f.deps);
    assert.equal(result.block.outcome, 'fail');
    assert.equal(result.failure?.subreason, 'keyboard-covered');
    assert.match(seen(result), ANDROID_COVER_REFUSAL);
    if (unsent)
      assert.match(
        seen(result),
        /scroll was not dispatched; .*submit.* stayed off screen after one scroll/,
      );
    else assert.doesNotMatch(seen(result), /scroll was not dispatched/);
    assert.equal(result.failure?.suggestion, ANDROID_COVER_SUGGESTION);
    assert.deepEqual(androidActions(f), {
      scrolls: 1,
      helpers: state === 'no hook' ? 0 : 1,
      blurs: 0,
      presses: 0,
      backs: 0,
    });
    assert.deepEqual(
      f.events
        .filter((event) => event.stage === 'dispatch' && event.code === 'ACCEPTED')
        .map((event) => event.action),
      unsent ? [] : ['scroll'],
    );
  });
}

test('F7: two bring-into-view scrolls spend the scroll allowance', async () => {
  const proof = screen({
    android: true,
    keyboard: false,
    rect: FOOTER,
    list: true,
    title: 'Further down',
  });
  const f = androidDevice(screen({ android: true, rect: { ...UNDER, y: 860 }, list: true }), proof);
  f.deps.judge = scriptedJudge((questions) => ({ target_1: choice(questions.target_1) }));
  const positions = [{ ...UNDER, y: 820 }, UNDER];
  const scroll = f.deps.scroll;
  f.deps.scroll = async (direction, context) => {
    const result = await scroll(direction, context);
    const rect = positions.shift();
    assert.ok(rect, 'no additional clearance scroll');
    f.show(screen({ android: true, rect, list: true, title: 'Further down' }));
    return result;
  };
  expectAndroidProofPress(f, proof);
  const result = await walkBlock(parsePlan('1. Tap Continue\n').blocks![0], f.deps);
  assert.equal(result.block.outcome, 'pass', seen(result));
  assert.deepEqual(androidActions(f), { scrolls: 2, helpers: 1, blurs: 1, presses: 1, backs: 0 });
  assert.equal(result.rows.at(-1)?.keyboardCleared, 'js');
});

test('F7: two spent scrolls with no focused input name both scrolls', async () => {
  const f = androidDevice(screen({ android: true, rect: { ...UNDER, y: 860 }, list: true }));
  f.deps.judge = scriptedJudge((questions) => ({ target_1: choice(questions.target_1) }));
  f.deps.dismissAndroidKeyboard = async () => {
    f.calls.push('helper');
    return 'none';
  };
  const positions = [{ ...UNDER, y: 820 }, UNDER];
  const scroll = f.deps.scroll;
  f.deps.scroll = async (direction, context) => {
    const result = await scroll(direction, context);
    const rect = positions.shift();
    assert.ok(rect, 'no additional clearance scroll');
    f.show(screen({ android: true, rect, list: true, title: 'Further down' }));
    return result;
  };
  const result = await walkBlock(parsePlan('1. Tap Continue\n').blocks![0], f.deps);
  assert.equal(result.block.outcome, 'fail');
  assert.equal(result.failure?.subreason, 'keyboard-covered');
  assert.match(seen(result), /stayed off screen after 2 scrolls; covered by keyboard/);
  assert.deepEqual(androidActions(f), { scrolls: 2, helpers: 1, blurs: 0, presses: 0, backs: 0 });
});

for (const edge of ['dispatch throws', 'settled read expires'] as const) {
  test(`F8: ${edge} without another mutation`, async () => {
    const f = androidDevice(screen({ rect: UNDER, list: true }));
    f.deps.scroll = async (_direction, context) => {
      context.authorize();
      f.calls.push('scroll');
      if (edge === 'dispatch throws') throw new Error('scroll dispatch failed');
      return POSSIBLY_PERFORMED;
    };
    if (edge === 'settled read expires') {
      let reads = 0;
      const now = f.deps.now;
      f.deps.now = () => (f.captures.length === 2 && reads++ > 0 ? 10_000 : now());
    }
    if (edge === 'dispatch throws') {
      await assert.rejects(walkBlock(tap(), f.deps), /scroll dispatch failed/);
    } else {
      const result = await walkBlock(tap(), f.deps);
      assert.equal(result.block.outcome, 'fail');
      assert.match(seen(result), /ACTION_OUTCOME_UNCERTAIN/);
      assert.equal(result.failure?.subreason, 'scroll-unverified');
    }
    assert.deepEqual(androidActions(f), { scrolls: 1, helpers: 0, blurs: 0, presses: 0, backs: 0 });
  });
}

test('AI-796 A1 refuses missing native type before touching focus', async () => {
  const shape = screen({ rect: UNDER, type: '' });
  const button = shape.elements.find((node) => node.testID === 'submit')!;
  button.kind = 'button';
  const f = device(shape);
  f.deps.platform = 'android';
  f.deps.dismissAndroidKeyboard = async () => {
    f.calls.push('dismiss');
    return 'none';
  };
  const out = await walkBlock(tap(), f.deps);
  assert.equal(out.failure?.subreason, 'keyboard-covered');
  assert.equal(count(f, 'dismiss'), 0);
  assert.deepEqual(dispatched(f), ['scroll']);
});

test('AI-796 A1 clears once and presses the ordinary exact target from its fresh read', async () => {
  const resolved = screen({ keyboard: false, rect: FOOTER });
  const f = androidDevice(screen({ rect: UNDER }), resolved);
  expectAndroidProofPress(f, resolved);
  f.deps.comparisonScreenshot = async () => {
    assert.fail('the optional baseline cannot replace the cleared observation');
  };
  const result = await walkBlock(tap(), f.deps);
  assert.equal(result.block.outcome, 'pass', JSON.stringify(result.failure));
  assert.deepEqual(dispatched(f), ['scroll', 'dismiss-keyboard', 'press']);
  assert.deepEqual(androidActions(f), { scrolls: 1, helpers: 1, blurs: 1, presses: 1, backs: 0 });
});

// Android lists the keyboard until its closing ends; saved runs show that outlasting one 500 ms pause.
function slowKeyboard(
  listedMs: number,
  gone: Screen,
  { still = screen({ rect: UNDER }), firstReadMs = 0 } = {},
) {
  const f = androidDevice(screen({ rect: UNDER }), gone);
  let goneAt = Infinity;
  let closedAt: number | undefined;
  // Start of each read after the close and before the press, counted from the close.
  const reads: number[] = [];
  let pressed = false;
  f.deps.dismissAndroidKeyboard = async (context) => {
    context.authorize();
    f.calls.push('helper');
    closedAt = f.deps.now();
    goneAt = closedAt + listedMs;
    f.show(still);
    return 'js';
  };
  const sleep = f.deps.sleep;
  f.deps.sleep = async (ms) => {
    await sleep(ms);
    if (f.deps.now() >= goneAt) f.show(gone);
  };
  const capture = f.deps.captureScreen;
  f.deps.captureScreen = async (options) => {
    if (closedAt !== undefined && !pressed) {
      reads.push(f.deps.now() - closedAt);
      if (reads.length === 1) await sleep(firstReadMs);
    }
    return capture(options);
  };
  const press = f.deps.press;
  f.deps.press = (ref, context, options) => {
    pressed = true;
    return press(ref, context, options);
  };
  return { ...f, reads, waited: () => f.deps.now() - closedAt! };
}

// Intent: a slow close is polled. 900 ms outlasts one poll, so reads at 500 and 1,000 ms tell polling
// apart from one longer pause.
test('a keyboard still listed at the first reading is read again, then the target is tapped once', async () => {
  const gone = screen({ keyboard: false, rect: FOOTER });
  const f = slowKeyboard(900, gone);
  const result = await walkBlock(tap(), f.deps);
  assert.equal(result.block.outcome, 'pass', seen(result));
  assert.deepEqual(androidActions(f), { scrolls: 1, helpers: 1, blurs: 0, presses: 1, backs: 0 });
  assert.equal(result.rows.at(-1)?.keyboardCleared, 'js');
  assert.deepEqual(f.reads, [500, 1000]);
});

// Intent: the limit of "Hide the keyboard" bounds the reads too, so a screen that clears late is not tapped.
test('a read that ends past the Hide the keyboard wait refuses the tap with no picture', async () => {
  const f = slowKeyboard(100, screen({ keyboard: false, rect: FOOTER }), {
    firstReadMs: HIDE_SETTLE_MS - 300,
  });
  const result = await walkBlock(tap(), f.deps);
  assert.equal(result.failure?.subreason, 'keyboard-covered', seen(result));
  assert.equal(result.failure?.screenshot, undefined);
  assert.deepEqual(androidActions(f), { scrolls: 1, helpers: 1, blurs: 0, presses: 0, backs: 0 });
});

// Intent: the target is judged only once Android no longer lists the keyboard.
test('a target lost behind a keyboard that stays listed refuses as covered', async () => {
  const f = slowKeyboard(Infinity, screen({ keyboard: false, rect: FOOTER }), {
    still: screen({ rect: UNDER, target: false }),
  });
  const result = await walkBlock(tap(), f.deps);
  assert.equal(result.failure?.subreason, 'keyboard-covered', seen(result));
  assert.deepEqual(androidActions(f), { scrolls: 1, helpers: 1, blurs: 0, presses: 0, backs: 0 });
});

test('a keyboard that stays listed refuses the tap within the Hide the keyboard wait', async () => {
  const f = slowKeyboard(Infinity, screen({ keyboard: false, rect: FOOTER }));
  const result = await walkBlock(tap(), f.deps);
  assert.equal(result.failure?.subreason, 'keyboard-covered', seen(result));
  assert.match(seen(result), ANDROID_COVER_REFUSAL);
  assert.ok(result.failure?.screenshot, 'a completed read keeps its picture');
  assert.deepEqual(androidActions(f), { scrolls: 1, helpers: 1, blurs: 0, presses: 0, backs: 0 });
  assert.ok(f.waited() > HIDE_SETTLE_MS - 1000 && f.waited() <= HIDE_SETTLE_MS, `${f.waited()}`);
});

for (const shape of [
  'no-runtime',
  'no-focus',
  'still-shown',
  'changed-front',
  'changed-content',
  'lost-reply',
] as const) {
  test(`AI-796 A1 covered tap refuses ${shape} after one scroll with zero tap`, async () => {
    const f = device(screen({ rect: UNDER }));
    f.deps.platform = 'android';
    let blurSends = 0;
    if (shape !== 'no-runtime') {
      f.deps.dismissAndroidKeyboard = async (context) => {
        f.calls.push('helper');
        if (shape === 'no-focus') return 'none';
        context.authorize();
        blurSends++;
        if (shape === 'lost-reply') return context.invalidate();
        if (shape === 'changed-front') f.show({ ...screen({ keyboard: false }), front: 'dialog' });
        if (shape === 'changed-content')
          f.show(screen({ keyboard: false, title: 'Different content' }));
        return 'js';
      };
    }
    const result = await walkBlock(tap(), f.deps);
    assert.equal(result.block.outcome, 'fail');
    if (shape === 'no-runtime' || shape === 'no-focus' || shape === 'still-shown') {
      assert.equal(result.failure?.subreason, 'keyboard-covered');
      assert.match(seen(result), /covered by keyboard/);
      assert.match(result.failure?.suggestion ?? '', /Dismiss the keyboard with an in-app control/);
    } else {
      assert.match(seen(result), /ACTION_CONTEXT_CHANGED|ACTION_OUTCOME_UNCERTAIN/);
    }
    assert.equal(blurSends, shape === 'no-runtime' || shape === 'no-focus' ? 0 : 1);
    assert.equal(count(f, 'helper'), shape === 'no-runtime' ? 0 : 1);
    assert.equal(count(f, 'scroll'), 1);
    assert.equal(count(f, 'press'), 0);
    assert.equal(count(f, 'back'), 0);
    assert.equal(count(f, 'dialog'), 0);
  });
}

// As the Android runner reports the text handle that the clearance swipe raises and the blur removes.
const TEXT_HANDLE: NativeNode = {
  ref: '@handle',
  type: 'android.view.View',
  parentIndex: 1,
  identifier: 'insertion_handle',
  textHandle: true,
  rect: { x: 60, y: 440, width: 40, height: 40 },
};

// On API 30 and API 37 emulators the handle's going was the only difference in every logged refusal.
test('a text handle that goes away with the keyboard still sends the tap', async () => {
  const resolved = screen({ keyboard: false, rect: FOOTER });
  const f = androidDevice(screen({ rect: UNDER, extra: [TEXT_HANDLE] }), resolved);
  expectAndroidProofPress(f, resolved);
  const result = await walkBlock(tap(), f.deps);
  assert.equal(result.block.outcome, 'pass', JSON.stringify(result.failure));
  assert.deepEqual(dispatched(f), ['scroll', 'dismiss-keyboard', 'press']);
});

const SAME_ID: NativeNode = { ...TEXT_HANDLE, ref: '@same-id', textHandle: undefined };
for (const [name, gone] of [
  ['an app row', { title: 'Typing a note', extra: [TEXT_HANDLE] }],
  ['an app element with the same testID as the text handle', { extra: [TEXT_HANDLE, SAME_ID] }],
] as [string, Shape][]) {
  test(`${name} that goes away with the keyboard refuses the tap`, async () => {
    const f = androidDevice(
      screen({ rect: UNDER, ...gone }),
      screen({ keyboard: false, rect: FOOTER }),
    );
    const result = await walkBlock(tap(), f.deps);
    assert.equal(result.block.outcome, 'fail');
    assert.match(seen(result), /ACTION_CONTEXT_CHANGED/);
    assert.deepEqual(dispatched(f), ['scroll', 'dismiss-keyboard']);
  });
}

test('AI-796 A1 viewport routes through one ordinary scroll with no keyboard clearance', async () => {
  const f = device(
    screen({ rect: UNDER, list: true, listRect: { x: 0, y: 120, width: 400, height: 370 } }),
  );
  f.deps.platform = 'android';
  f.deps.dismissAndroidKeyboard = async () => assert.fail('viewport does not clear IME');
  f.deps.scroll = async (_direction, context) => {
    context.authorize();
    f.calls.push('scroll');
    f.show(
      screen({ rect: ABOVE, list: true, listRect: { x: 0, y: 120, width: 400, height: 370 } }),
    );
    return { ok: true, proven: true };
  };
  assert.equal((await walkBlock(tap(), f.deps)).block.outcome, 'pass');
  assert.deepEqual(dispatched(f), ['scroll', 'press']);
});

const B0_NEXT =
  'The keyboard covers this text. Wait on the field or on text above the keyboard, or dismiss the keyboard with an in-app control first.';
const B0_TITLE: Shape = { rect: UNDER, type: 'android.widget.TextView' };
const b0Plan = (kind: 'check' | 'wait', label = 'Continue') =>
  parsePlan(kind === 'check' ? `✓ "${label}"\n` : `1. Wait for "${label}"\n`).blocks![0];

for (const kind of ['check', 'wait'] as const) {
  test(`B0 names sole cover for ${kind}`, async () => {
    const f = device(screen(B0_TITLE));
    f.deps.platform = 'android';
    const result = await walkBlock(b0Plan(kind), f.deps);
    assert.equal(result.block.outcome, 'fail');
    assert.equal(result.failure?.subreason, 'keyboard-covered', seen(result));
    assert.equal(result.failure?.suggestion, B0_NEXT);
    assert.deepEqual(dispatched(f), []);
  });

  test(`B0 mask note for ${kind} stays separate from the cause`, async () => {
    const candidate = screen(B0_TITLE);
    candidate.elements.push({
      ...candidate.elements[0],
      kind: 'input',
      label: 'private-test-value',
      secure: true,
    });
    const f = device(candidate);
    f.deps.platform = 'android';
    const privacy = new ObservedPrivacy();
    privacy.observePrivateFill('private-test-value');
    const misses: unknown[] = [];
    f.deps.targetMiss = (event) => misses.push(event);
    const result = await walkBlock(b0Plan(kind), f.deps, 0, [], privacy);
    assert.equal(result.failure?.subreason, 'keyboard-covered', seen(result));
    assert.match(seen(result), /candidate labels are masked by the privacy rule/);
    assert.equal(misses.length, 1);
    const logged = JSON.stringify(misses);
    assert.match(logged, /"labelsWithheld":true/);
    assert.match(logged, /"identifier":"•••"/);
    assert.match(logged, /"label":"•••"/);
    assert.doesNotMatch(JSON.stringify({ misses, result }), /private-test-value/);
  });
}

const b0Exclusions = {
  'zero frame': { ...B0_TITLE, rect: { ...UNDER, height: 0 } },
  'missing frame': { ...B0_TITLE, noFrame: true, nativeHidden: true },
  'nonliteral kind': { ...B0_TITLE, type: 'android.widget.ImageView' },
  'ambiguous label': { ...B0_TITLE, duplicate: true },
  'higher app window': { ...B0_TITLE, higherWindow: { ...UNDER, width: 400 } },
  'viewport clip': { ...B0_TITLE, list: true, listRect: { x: 0, y: 0, width: 400, height: 510 } },
  'IME chrome extension only': {
    ...B0_TITLE,
    rect: { ...UNDER, y: 650 },
    keyboardRect: { ...KEYBOARD, height: 40 },
  },
  'composed exact input': { ...B0_TITLE, type: 'android.widget.EditText', targetValue: 'value' },
} satisfies Record<string, Shape>;

for (const [name, shape] of Object.entries(b0Exclusions)) {
  test(`B0 competing cause: ${name}`, async () => {
    for (const kind of ['check', 'wait'] as const) {
      const f = device(screen(shape));
      f.deps.platform = 'android';
      const result = await walkBlock(b0Plan(kind), f.deps);
      assert.equal(result.block.outcome, 'fail', `${kind}: ${seen(result)}`);
      assert.notEqual(result.failure?.subreason, 'keyboard-covered', `${kind}: ${seen(result)}`);
      assert.notEqual(result.failure?.suggestion, B0_NEXT);
    }
  });
}

test('B0 competing cause: duplicate same-spelling identifiers', async () => {
  const f = device(screen({ ...B0_TITLE, duplicateIds: true }));
  f.deps.platform = 'android';
  const result = await walkBlock(b0Plan('wait'), f.deps);
  assert.equal(result.block.outcome, 'fail');
  assert.match(seen(result), /2 elements carry the identifier/);
  assert.notEqual(result.failure?.subreason, 'keyboard-covered');
  assert.notEqual(result.failure?.suggestion, B0_NEXT);
});

// A Wait that fails under the keyboard says so, also when its time limit cut its last poll: the complete read after it
// shows the text still covered.
test('B0 a cut Wait poll leaves the miss to the complete read after it', async () => {
  const f = device(screen(B0_TITLE));
  f.deps.platform = 'android';
  const capture = f.deps.captureScreen;
  let reads = 0;
  f.deps.captureScreen = (options) => {
    if (++reads === 3) throw new CaptureDeadline();
    return capture(options);
  };
  const result = await walkBlock(b0Plan('wait'), f.deps);
  assert.equal(reads, 4);
  assert.equal(result.block.outcome, 'fail');
  assert.equal(result.failure?.subreason, 'keyboard-covered', seen(result));
  assert.equal(result.failure?.suggestion, B0_NEXT);
});

for (const kind of ['check', 'wait'] as const) {
  test(`B0 latest read rejected for ${kind}`, async () => {
    const f = device(screen(B0_TITLE));
    f.deps.platform = 'android';
    const capture = f.deps.captureScreen;
    let reads = 0;
    f.deps.captureScreen = (options) => {
      if (++reads > (kind === 'check' ? 1 : 2)) throw new CaptureDeadline();
      return capture(options);
    };
    const result = await walkBlock(b0Plan(kind), f.deps);
    assert.equal(result.block.outcome, 'fail');
    assert.notEqual(result.failure?.subreason, 'keyboard-covered', seen(result));
    assert.notEqual(result.failure?.suggestion, B0_NEXT);
  });
}

function recordB0Actions(f: ReturnType<typeof device>, calls: unknown[], afterPress?: Screen) {
  for (const operation of [
    'press',
    'fill',
    'scroll',
    'back',
    'dialog',
    'hideDevMenu',
    'typeFocused',
    'setByHandler',
    'dismissKeyboard',
    'dismissAndroidKeyboard',
    'blurFocusedInput',
    'hitProbe',
  ] as const) {
    const original = f.deps[operation];
    if (!original && operation !== 'dismissAndroidKeyboard') continue;
    Object.assign(f.deps, {
      [operation]: (...args: unknown[]) => {
        calls.push([operation, typeof args[0] === 'string' ? args[0] : null]);
        if (operation === 'press' && afterPress) f.show(afterPress);
        return original ? Reflect.apply(original, f.deps, args) : Promise.resolve('none');
      },
    });
  }
}

const b0Read = (budgetMs: number | null = null, platformPresence = false) => [
  'capture',
  platformPresence,
  false,
  budgetMs,
];
const b0Polls = Array.from({ length: 30 }, (_, i) => b0Read(15_000 - 500 * i));
// A failed literal check reads again every 500 ms within its 15 s allowance.
const b0CheckPolls = Array.from({ length: 29 }, (_, i) => b0Read(14_500 - 500 * i));
// Recorded from the walker before the keyboard-covered diagnosis existed: a miss adds no read,
// action or screenshot.
const B0_CALLS = {
  'sole check': [b0Read(), ['screenshot'], b0Read(null, true), ...b0CheckPolls, ['screenshot']],
  'sole wait': [...b0Polls, b0Read(null, true), ['screenshot']],
  'zero-height under IME': [
    b0Read(),
    ['screenshot'],
    b0Read(null, true),
    ...b0CheckPolls,
    ['screenshot'],
  ],
  'unframed text still passes': [b0Read(), ['screenshot']],
  '550 ms deadline': [b0Read(15_000), b0Read(50), b0Read(null, true)],
  'composed replacement': [b0Read(), ['screenshot'], b0Read(null, true), ...b0CheckPolls],
  'ordinary LogBox recovery': [
    b0Read(),
    ['screenshot'],
    b0Read(null, true),
    ['press', '@submit'],
    b0Read(null, true),
    b0Read(),
    ['screenshot'],
  ],
  'iOS check': [b0Read(), ['screenshot'], b0Read(null, true), ...b0CheckPolls, ['screenshot']],
  'iOS wait': [...b0Polls, b0Read(null, true), ['screenshot']],
};

test('B0 parity keeps verdicts and dependency calls', async (t) => {
  for (const [name, kind, platform] of [
    ['sole check', 'check', 'android'],
    ['sole wait', 'wait', 'android'],
    ['zero-height under IME', 'check', 'android'],
    ['unframed text still passes', 'check', 'android'],
    ['550 ms deadline', 'wait', 'android'],
    ['composed replacement', 'check', 'android'],
    ['ordinary LogBox recovery', 'check', 'android'],
    ['iOS check', 'check', 'ios'],
    ['iOS wait', 'wait', 'ios'],
  ] as const) {
    const label = name === 'composed replacement' ? 'Notes: Continue' : 'Continue';
    const shape = name === 'zero-height under IME' ? b0Exclusions['zero frame'] : B0_TITLE;
    const covered = screen({
      ...shape,
      targetLabel: label,
      noFrame: name === 'unframed text still passes',
    });
    const f = device(covered);
    f.deps.platform = platform;
    const calls: unknown[] = [];
    const capture = f.deps.captureScreen;
    const sleep = f.deps.sleep;
    let reads = 0;
    let alreadyWaited = false;
    if (name === '550 ms deadline') {
      f.deps.sleep = async (ms) => {
        if (!alreadyWaited) {
          alreadyWaited = true;
          await sleep(WAIT_BUDGET_MS - 550);
        }
        await sleep(ms);
      };
    }
    f.deps.captureScreen = async (options) => {
      calls.push([
        'capture',
        !!options?.platformPresence,
        !!options?.typography,
        options?.budgetMs ?? null,
      ]);
      reads += 1;
      if (reads === 2 && name === '550 ms deadline') {
        await sleep(100);
        f.show(screen({ ...B0_TITLE, rect: ABOVE }));
      }
      if (reads === 2 && name === 'composed replacement') {
        f.show(
          screen({
            ...B0_TITLE,
            rect: { ...UNDER, height: 0 },
            type: 'android.widget.EditText',
            targetLabel: 'Notes',
            targetValue: 'Continue',
          }),
        );
      }
      if (reads === 2 && name === 'ordinary LogBox recovery') {
        f.show({
          ...screen({ keyboard: false, rect: ABOVE, targetLabel: 'Dismiss' }),
          front: 'dev-redbox',
          devError: { variant: 'logbox', dismissRef: '@submit' },
        });
      }
      return capture(options);
    };
    recordB0Actions(
      f,
      calls,
      name === 'ordinary LogBox recovery'
        ? screen({ ...B0_TITLE, keyboard: false, rect: ABOVE })
        : undefined,
    );
    const screenshot = f.deps.screenshot;
    f.deps.screenshot = async (file) => {
      calls.push(['screenshot']);
      return screenshot(file);
    };
    const result = await walkBlock(b0Plan(kind, label), f.deps);
    const expected =
      name === 'unframed text still passes' || name === 'ordinary LogBox recovery'
        ? 'pass'
        : 'fail';
    assert.equal(result.block.outcome, expected, `${name}: ${seen(result)}`);
    assert.deepEqual(calls, B0_CALLS[name], name);
    if (name === '550 ms deadline')
      assert.match(seen(result), /ITEM_DEADLINE_EXCEEDED|VISIBILITY_UNSURE/);
    if (platform === 'ios') assert.equal(result.failure?.subreason, 'keyboard-covered', name);
  }

  for (const selector of [{ text: 'Continue' }, { id: 'submit' }] as const) {
    const block = b0Plan('wait');
    const store = {
      appRoot: mkdtempSync(joinPath(tmpdir(), 'qaren-b0-replay-')),
      appId: 'qa.app',
      platform: 'android' as const,
    };
    t.after(() => rmSync(store.appRoot, { recursive: true, force: true }));
    const serialized = serializeBlock(
      block,
      [
        {
          block: block.slug,
          line: block.items[0].line,
          outcome: 'pass',
          selector,
        },
      ],
      store,
    );
    assert.ok('yaml' in serialized, JSON.stringify(serialized));
    const actions = joinPath(store.appRoot, '.qaren', 'actions');
    mkdirSync(actions, { recursive: true });
    writeFileSync(joinPath(actions, `${block.slug}.yaml`), serialized.yaml);
    const id = 'id' in selector;
    const f = device(screen({ ...B0_TITLE, rect: id ? ABOVE : UNDER }));
    f.deps.platform = 'android';
    const sleep = f.deps.sleep;
    f.deps.sleep = async (ms) => {
      await sleep(ms);
      f.show(screen({ ...B0_TITLE, rect: ABOVE }));
    };
    const result = await runPlan([block], f.deps, [], store);
    assert.equal(result.verdict, 'PASS', JSON.stringify(result.failure));
    assert.match(result.path, id ? /^replay$/ : /^replay→walk@/);
  }
});

// Android removes its text handle about four seconds after a touch, whatever the tap being judged did.
for (const [name, before, after, outcome] of [
  ['only the text handle left', { extra: [TEXT_HANDLE] }, {}, 'fail'],
  ['the text handle stayed', { extra: [TEXT_HANDLE] }, { extra: [TEXT_HANDLE] }, 'fail'],
  [
    'the text handle left and the app changed',
    { title: 'Step 1', extra: [TEXT_HANDLE] },
    { title: 'Step 2' },
    'pass',
  ],
  ['only the text handle appeared', {}, { extra: [TEXT_HANDLE] }, 'pass'],
  ['an app element with the same testID left', { extra: [SAME_ID] }, {}, 'pass'],
] as [string, Shape, Shape, 'pass' | 'fail'][]) {
  test(`an Android tap after which ${name}: ${outcome}`, async () => {
    const f = androidDevice(screen({ keyboard: false, rect: ABOVE, ...before }));
    f.deps.press = async (_ref, context) => {
      context.authorize();
      f.calls.push('press');
      f.show(screen({ keyboard: false, rect: ABOVE, ...after }));
      return { ok: true, proven: false };
    };
    const result = await walkBlock(tap(), f.deps);
    assert.equal(count(f, 'press'), 1, JSON.stringify(result));
    assert.equal(result.block.outcome, outcome, JSON.stringify(result.failure));
    if (outcome === 'fail') assert.equal(result.failure?.subreason, 'press-retry-no-effect');
  });
}
