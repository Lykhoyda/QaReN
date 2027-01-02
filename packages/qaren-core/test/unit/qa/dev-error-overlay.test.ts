import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parsePlan } from '../../../dist/qa/plan.js';
import { runPlan } from '../../../dist/qa/walker.js';
import { devErrorOverlay, frontFromSurface, join } from '../../../dist/qa/screen.js';
import type { NativeNode, Screen } from '../../../dist/qa/screen.js';
import { nativeDevOverlayObservation } from '../../../dist/qa/capture.js';
import { DEV_ERROR_DISMISSALS } from '../../../dist/qa/walker.js';
import { QaDispatchError } from '../../../dist/domain/qa-dispatch.js';
import type { ActResult, WalkerDeps } from '../../../dist/qa/walker.js';
import { element, screen } from './judgment-fixtures.ts';

// Value-free shapes from React Native's RCTRedBox and LogBox inspector sources, not recorded from a device.
const FULL = { x: 0, y: 0, width: 402, height: 874 };
const rect = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });

function tree(
  ...windows: Array<Array<Omit<NativeNode, 'ref' | 'parentIndex'> & { parent?: number }>>
) {
  const nodes: NativeNode[] = [{ ref: 'e0', index: 0, type: 'Application', rect: FULL }];
  for (const children of windows) {
    const window = nodes.length;
    nodes.push({ ref: `e${window}`, index: window, parentIndex: 0, type: 'Window', rect: FULL });
    for (const { parent, ...child } of children)
      nodes.push({
        ref: `e${nodes.length}`,
        index: nodes.length,
        parentIndex: parent === undefined ? window : window + parent,
        ...child,
      });
  }
  return nodes;
}

const appContent = [
  { type: 'Other', rect: FULL },
  { type: 'StaticText', label: 'Settings', rect: rect(16, 120, 220, 24), parent: 1 },
  { type: 'Button', label: 'Dismiss', rect: rect(16, 780, 370, 48), parent: 1 },
];
const redbox = [
  { type: 'Other', rect: FULL },
  { type: 'StaticText', label: 'CANARY_STACK_FRAME', identifier: 'redbox-error', parent: 1 },
  { type: 'Button', label: 'Dismiss\n(ESC)', identifier: 'redbox-dismiss', parent: 1 },
  { type: 'Button', label: 'Reload\n(⌘R)', identifier: 'redbox-reload', parent: 1 },
  { type: 'Button', label: 'Copy\n(⌥⇧⌘C)', identifier: 'redbox-copy', parent: 1 },
];
const logbox = (level: 'error' | 'syntax') =>
  level === 'error'
    ? [
        { type: 'Other', rect: FULL },
        { type: 'StaticText', label: 'Log 1 of 2', parent: 1 },
        { type: 'StaticText', label: 'CANARY_MESSAGE', parent: 1 },
        { type: 'Button', label: 'Dismiss', parent: 1 },
        { type: 'StaticText', label: 'Dismiss', parent: 4 },
        { type: 'Button', label: 'Minimize', parent: 1 },
      ]
    : [
        { type: 'Other', rect: FULL },
        { type: 'StaticText', label: 'Failed to compile', parent: 1 },
        { type: 'StaticText', label: 'This error cannot be dismissed.', parent: 1 },
      ];

test('the native RedBox is a development error front with its own Dismiss control', () => {
  const nodes = tree(appContent, redbox);
  assert.equal(frontFromSurface(undefined, nodes), 'dev-redbox');
  const dismiss = nodes.find((node) => node.identifier === 'redbox-dismiss')!;
  assert.deepEqual(devErrorOverlay(nodes), { variant: 'redbox', dismissRef: dismiss.ref });
  assert.deepEqual(
    nativeDevOverlayObservation({
      nodes,
      truncated: false,
      normalizationDroppedNodes: 0,
      snapshotVerdict: { state: 'ok', nodeCount: nodes.length, refMapUpdated: true, reasons: [] },
    }),
    { state: 'shown', front: 'dev-redbox' },
  );
});

test('Android native RedBox uses its own Dismiss resource rather than an app Dismiss button', () => {
  const nodes = tree(appContent, [
    { type: 'Other', rect: FULL, identifier: 'rn_redbox_stack' },
    { type: 'Button', label: 'Dismiss', identifier: 'rn_redbox_dismiss_button' },
    { type: 'Button', label: 'Reload', identifier: 'rn_redbox_reload_button' },
  ]);
  assert.equal(frontFromSurface(undefined, nodes), 'dev-redbox');
  assert.deepEqual(devErrorOverlay(nodes), {
    variant: 'redbox',
    dismissRef: nodes.find((node) => node.identifier === 'rn_redbox_dismiss_button')!.ref,
  });
  assert.deepEqual(
    devErrorOverlay(tree([{ type: 'Other', rect: FULL, identifier: 'rn_redbox_stack' }])),
    { variant: 'redbox' },
  );
});

test('the LogBox inspector is recognized by its fixed header and footer in one window', () => {
  const nodes = tree(appContent, logbox('error'));
  assert.equal(frontFromSurface(undefined, nodes), 'dev-redbox');
  // The outer button, not its own label text, is the one Dismiss control.
  const outer = nodes.find(
    (node) => node.type === 'Button' && node.label === 'Dismiss' && node.index! > 4,
  )!;
  assert.deepEqual(devErrorOverlay(nodes), { variant: 'logbox', dismissRef: outer.ref });
});

test('a syntax-error LogBox has no Dismiss control to press', () => {
  const nodes = tree(appContent, logbox('syntax'));
  assert.equal(frontFromSurface(undefined, nodes), 'dev-redbox');
  assert.deepEqual(devErrorOverlay(nodes), { variant: 'logbox' });
});

test('app screens with Dismiss, Minimize or log text in different windows stay the app', () => {
  assert.equal(frontFromSurface(undefined, tree(appContent)), 'app');
  assert.equal(devErrorOverlay(tree(appContent)), undefined);
  const split = tree(
    [...appContent, { type: 'Button', label: 'Minimize', parent: 1 }],
    [{ type: 'StaticText', label: 'Log 1 of 2', rect: rect(0, 0, 80, 20) }],
  );
  assert.equal(devErrorOverlay(split), undefined);
});

test('an alert and a dev menu keep precedence over the error overlay', () => {
  const alert = tree(appContent, redbox);
  alert[0] = { ...alert[0], type: 'Alert' };
  assert.equal(frontFromSurface(undefined, alert), 'dialog');
  assert.equal(frontFromSurface('expo_dev_menu', tree(appContent, redbox)), 'dev-menu');
});

const CANARY = 'CANARY_STACK_FRAME at render (App.tsx:12)';
const home = () => screen([element('@settings', 'Settings')]);
const overlay = (dismissRef: string | null = '@dismiss'): Screen => ({
  ...screen([
    element('@dismiss', 'Dismiss\n(ESC)', { testID: 'redbox-dismiss' }),
    element('@stack', CANARY, { kind: 'text' }),
  ]),
  front: 'dev-redbox',
  devError: { variant: 'redbox', ...(dismissRef ? { dismissRef } : {}) },
});

function app(initial: Screen, options: { reappear?: number; pressed?: Screen } = {}) {
  let current = initial;
  let reappear = options.reappear ?? 0;
  const actions: string[] = [];
  const shots: string[] = [];
  const deps: WalkerDeps = {
    async captureScreen() {
      return current;
    },
    async press(ref, context) {
      context!.authorize();
      actions.push(`press ${ref}`);
      if (ref === '@dismiss') current = reappear-- > 0 ? overlay() : home();
      else current = options.pressed ?? screen([element('@done', 'Done')]);
      return { ok: true, proven: false, executed: true };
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
    async dialog() {
      throw new Error('unexpected dialog');
    },
    async hideDevMenu() {
      throw new Error('unexpected dev menu');
    },
    async screenshot(name) {
      shots.push(name);
      return name;
    },
    now: () => 0,
    async sleep() {},
    row() {},
  };
  return { deps, actions, shots };
}

const tapPlan = () => parsePlan('1. Tap "Settings"\n✓ "Done"').blocks!;

test('an error overlay in front of a tap is dismissed with its own control, then the tap runs', async () => {
  const f = app(overlay());
  const result = await runPlan(tapPlan(), f.deps);
  assert.equal(result.verdict, 'PASS');
  assert.deepEqual(f.actions, ['press @dismiss', 'press @settings']);
  const retry = result.steps.filter((row) => row.retryCause === 'DEV_REDBOX');
  assert.equal(retry.length, 1);
  assert.deepEqual(retry[0].devError, { variant: 'redbox', dismissal: 1 });
  assert.equal(retry[0].outcome, 'retry');
  assert.match(retry[0].reason!, /development error overlay/);
  assert.ok(!JSON.stringify(result).includes('CANARY'));
});

test("React's error-screen flag does not skip the dismissal of a natively identified overlay", async () => {
  const f = app({ ...overlay(), renderError: true });
  const result = await runPlan(tapPlan(), f.deps);
  assert.equal(result.verdict, 'PASS');
  assert.deepEqual(f.actions, ['press @dismiss', 'press @settings']);
});

test('an error screen only React reports still fails the step without a dismissal', async () => {
  const f = app({ ...home(), renderError: true });
  const result = await runPlan(tapPlan(), f.deps);
  assert.equal(result.verdict, 'FAIL');
  assert.deepEqual(f.actions, []);
});

test('an overlay that returns is dismissed at most three times for one step, then refused', async () => {
  for (const reappear of [1, 2]) {
    const f = app(overlay(), { reappear });
    const result = await runPlan(tapPlan(), f.deps);
    assert.equal(result.verdict, 'PASS', `reappear=${reappear}`);
    assert.equal(f.actions.filter((a) => a === 'press @dismiss').length, reappear + 1);
  }
  const f = app(overlay(), { reappear: 10 });
  const result = await runPlan(tapPlan(), f.deps);
  assert.equal(result.verdict, 'REFUSED');
  assert.equal(result.code, 'DEV_REDBOX_REPEATED');
  assert.equal(DEV_ERROR_DISMISSALS, 3);
  assert.deepEqual(f.actions, ['press @dismiss', 'press @dismiss', 'press @dismiss']);
  assert.deepEqual(
    result.steps
      .filter((row) => row.retryCause === 'DEV_REDBOX')
      .map((row) => row.devError?.dismissal),
    [1, 2, 3],
  );
  assert.ok(!JSON.stringify(result).includes('CANARY'));
  assert.match(
    result.failure!.seen,
    /A development error overlay was in front; \d+ lines withheld\./,
  );
  assert.deepEqual(f.shots, []);
});

test('each step has its own dismissal budget', { timeout: 5_000 }, async () => {
  const shown = home();
  // Two overlays before each wait: four dismissals in all, two per step.
  const after = [overlay(), shown, overlay(), screen([element('@done', 'Done')])];
  let current = overlay();
  let returned = false;
  const f = app(current);
  f.deps.captureScreen = async () => current;
  f.deps.press = async (ref, context) => {
    context!.authorize();
    f.actions.push(`press ${ref}`);
    current = after.shift()!;
    return { ok: true, proven: false, executed: true };
  };
  // The overlay returns on its own while the second step waits.
  f.deps.sleep = async () => {
    if (current === shown && !returned) {
      returned = true;
      current = overlay();
    }
  };
  const result = await runPlan(
    parsePlan('1. Wait for "Settings"\n2. Wait for "Done"').blocks!,
    f.deps,
  );
  assert.equal(result.verdict, 'PASS');
  assert.equal(f.actions.length, 4);
});

test('a plain wait behind an error overlay recovers once the overlay is dismissed', async () => {
  const f = app(overlay());
  const result = await runPlan(parsePlan('1. Wait for "Settings"').blocks!, f.deps);
  assert.equal(result.verdict, 'PASS');
  assert.deepEqual(f.actions, ['press @dismiss']);
});

test('an overlay first seen after the planned press is refused without dismissing or replaying', async () => {
  const f = app(home(), { pressed: overlay() });
  const result = await runPlan(tapPlan(), f.deps);
  assert.equal(result.verdict, 'REFUSED');
  assert.equal(result.code, 'DEV_REDBOX_ACTION_UNCERTAIN');
  assert.deepEqual(f.actions, ['press @settings']);
  assert.ok(!JSON.stringify(result).includes('CANARY'));
});

test('an overlay without a pressable Dismiss control is refused without tapping', async () => {
  const f = app(overlay(null));
  const result = await runPlan(tapPlan(), f.deps);
  assert.equal(result.verdict, 'REFUSED');
  assert.equal(result.code, 'DEV_REDBOX_NO_SAFE_DISMISS');
  assert.deepEqual(f.actions, []);
});

test('a Dismiss that is not dispatched is refused and never retried', async () => {
  const f = app(overlay());
  f.deps.press = async (ref) => {
    f.actions.push(`press ${ref}`);
    return { ok: false, executed: false, error: 'not dispatched' };
  };
  const result = await runPlan(tapPlan(), f.deps);
  assert.equal(result.verdict, 'REFUSED');
  assert.equal(result.code, 'DEV_REDBOX_DISMISS_FAILED');
  assert.deepEqual(f.actions, ['press @dismiss']);
});

test('a Dismiss whose dispatch throws is refused with the overlay cause', async () => {
  const f = app(overlay());
  f.deps.press = async (ref, context) => {
    context!.authorize();
    f.actions.push(`press ${ref}`);
    throw new Error('runner lost the element');
  };
  const result = await runPlan(tapPlan(), f.deps);
  assert.equal(result.verdict, 'REFUSED');
  assert.equal(result.code, 'DEV_REDBOX_DISMISS_FAILED');
  assert.deepEqual(f.actions, ['press @dismiss']);
});

test('a check behind an error overlay is judged only after the overlay is dismissed', async () => {
  const f = app(overlay());
  const result = await runPlan(parsePlan('✓ "Settings"').blocks!, f.deps);
  assert.equal(result.verdict, 'PASS');
  assert.deepEqual(f.actions, ['press @dismiss']);
});

for (const failure of ['throw', 'not-dispatched'] as const) {
  test(`a second Dismiss that fails (${failure}) records its cause and dismissal number`, async () => {
    const f = app(overlay(), { reappear: 1 });
    const press = f.deps.press;
    let dismissals = 0;
    f.deps.press = async (ref, context) => {
      if (++dismissals === 1) return press(ref, context);
      f.actions.push(`press ${ref}`);
      if (failure === 'throw') throw new Error('runner unavailable');
      return { ok: false, executed: false };
    };
    const result = await runPlan(tapPlan(), f.deps);
    assert.equal(result.code, 'DEV_REDBOX_DISMISS_FAILED');
    assert.deepEqual(f.actions, ['press @dismiss', 'press @dismiss']);
    assert.deepEqual(
      result.steps.filter((row) => row.devError).map((row) => [row.outcome, row.devError]),
      [
        ['retry', { variant: 'redbox', dismissal: 1 }],
        ['fail', { variant: 'redbox', dismissal: 2 }],
      ],
    );
  });
}

test('an uncertain planned press stays terminal when a system dialog replaces RedBox', async () => {
  const f = app(home(), { pressed: overlay() });
  const capture = f.deps.captureScreen;
  let observed = false;
  f.deps.captureScreen = async (options) => {
    if (observed) return { ...home(), front: 'dialog' };
    const current = await capture(options);
    if (current.front === 'dev-redbox') observed = true;
    return current;
  };
  f.deps.dialog = async () => assert.fail('uncertain actions cannot enter dialog recovery');
  const result = await runPlan(tapPlan(), f.deps);
  assert.equal(result.code, 'DEV_REDBOX_ACTION_UNCERTAIN');
  assert.deepEqual(f.actions, ['press @settings']);
});

test('a RedBox at 14s cannot restart a 15s wait and accept a target at 20s', async () => {
  const f = app(screen([]));
  let clock = 0;
  let dismissed = false;
  f.deps.now = () => clock;
  f.deps.sleep = async (ms) => {
    clock = clock === 0 ? 14_000 : clock + ms;
  };
  f.deps.captureScreen = async ({ budgetMs } = {}) => {
    if (budgetMs === undefined) assert.equal(clock, 15_000);
    else assert.ok(budgetMs <= 15_000 - clock);
    return clock >= 20_000 ? home() : clock >= 14_000 && !dismissed ? overlay() : screen([]);
  };
  f.deps.press = async (ref, context) => {
    assert.ok(context!.deadline <= 15_000);
    context!.authorize();
    f.actions.push(`press ${ref}`);
    dismissed = true;
    return { ok: true, executed: true };
  };
  const result = await runPlan(parsePlan('1. Wait for "Settings"').blocks!, f.deps);
  assert.equal(result.verdict, 'FAIL');
  assert.ok(clock <= 15_000);
  assert.deepEqual(f.actions, ['press @dismiss']);
});

// The asked rule: the failure says only what one read showed, so a whole text that only the read after Dismiss
// held makes no claim of it false.
test('a Wait says a read showed its words inside a longer text, whatever the read after Dismiss held', async () => {
  const f = app(overlay());
  // Joined from native nodes: only a joined read says which elements give the screen its text.
  const longer = join(
    tree([{ type: 'StaticText', label: 'Settings updated', rect: rect(16, 120, 220, 24) }]),
    [],
  );
  longer.coverage = { native: 'complete', react: 'complete' };
  let dismissed = false;
  const afterDismiss: Screen[] = [];
  let clock = 0;
  f.deps.now = () => clock;
  f.deps.sleep = async (ms) => {
    clock += ms;
  };
  f.deps.captureScreen = async () => {
    clock += 100;
    if (!dismissed) return overlay();
    const read = afterDismiss.length ? longer : home();
    afterDismiss.push(read);
    return read;
  };
  f.deps.press = async (_ref, context) => {
    context!.authorize();
    dismissed = true;
    return { ok: true, executed: true };
  };
  const result = await runPlan(parsePlan('1. Wait for "Settings"').blocks!, f.deps);
  assert.equal(result.verdict, 'FAIL');
  assert.ok(afterDismiss.length > 1, 'no retry read followed the read after Dismiss');
  const failed = result.steps.filter((row) => row.outcome === 'fail');
  assert.equal(failed.length, 1);
  for (const text of [String(failed[0].reason), result.failure!.seen])
    assert.match(text, /a read showed the quoted words inside a longer text/);
});

for (const boundary of ['dismiss', 'clearance', 'resume', 'within-budget'] as const) {
  for (const step of ['Wait for "Settings"', 'Scroll down until "Settings"']) {
    test(`${step} preserves its original budget through overlay ${boundary}`, async () => {
      const f = app(overlay());
      let clock = 0;
      let dismissed = false;
      const budgets: number[] = [];
      f.deps.now = () => clock;
      f.deps.captureScreen = async ({ budgetMs } = {}) => {
        assert.ok(budgetMs !== undefined);
        budgets.push(budgetMs);
        if (!dismissed) return overlay();
        if (boundary === 'clearance') clock = 100_000;
        if (boundary === 'resume' && budgets.length === 4) clock = 100_000;
        return home();
      };
      f.deps.press = async (_ref, context) => {
        context!.authorize();
        assert.ok(context!.deadline <= budgets[0]);
        dismissed = true;
        clock = boundary === 'dismiss' ? 100_000 : 500;
        return { ok: true, executed: true };
      };
      const result = await runPlan(parsePlan(`1. ${step}`).blocks!, f.deps);
      if (boundary === 'resume') {
        assert.equal(result.verdict, 'FAIL');
        assert.equal(budgets[3], budgets[0] - 500);
      } else if (boundary === 'within-budget') {
        assert.equal(result.verdict, 'PASS');
      } else {
        assert.equal(result.verdict, 'REFUSED');
        assert.equal(result.code, 'DEV_REDBOX_CLEARANCE_UNPROVEN');
      }
    });
  }
}

// React Native's LogBox footer: an accessible TouchableWithoutFeedback (an `Other` labelled by its
// text, with no accessibility identifier) inside a SafeAreaView, in the inspector's own window.
const logboxFooter = [
  { type: 'Other', rect: FULL },
  { type: 'StaticText', label: 'Log 1 of 1', rect: rect(150, 60, 100, 20), parent: 1 },
  { type: 'StaticText', label: 'CANARY_MESSAGE', rect: rect(16, 120, 370, 40), parent: 1 },
  { type: 'Other', rect: rect(0, 800, 201, 48), parent: 1 },
  { type: 'Other', label: 'Dismiss', rect: rect(0, 800, 201, 48), parent: 4 },
  { type: 'Other', rect: rect(201, 800, 201, 48), parent: 1 },
  { type: 'Other', label: 'Minimize', rect: rect(201, 800, 201, 48), parent: 6 },
];

test('the LogBox footer Dismiss is selected in its own window, not the app button of the same name', () => {
  const nodes = tree(appContent, logboxFooter);
  assert.equal(frontFromSurface(undefined, nodes), 'dev-redbox');
  const own = nodes.find((node) => node.type === 'Other' && node.label === 'Dismiss')!;
  assert.deepEqual(devErrorOverlay(nodes), { variant: 'logbox', dismissRef: own.ref });
});

const logboxScreen = (): Screen => ({
  ...screen([
    element('@lbdismiss', 'Dismiss', { kind: 'other' }),
    element('@lbminimize', 'Minimize', { kind: 'other' }),
    element('@stack', CANARY, { kind: 'text' }),
  ]),
  front: 'dev-redbox',
  devError: { variant: 'logbox', dismissRef: '@lbdismiss' },
});

// Presses of the LogBox Dismiss answer from `outcomes` in order; any other press reaches the app.
function logboxApp(outcomes: Array<'ok' | ActResult>) {
  const f = app(logboxScreen());
  let current = logboxScreen();
  f.deps.captureScreen = async () => current;
  f.deps.press = async (ref, context) => {
    f.actions.push(`press ${ref}`);
    if (ref !== '@lbdismiss') {
      context!.authorize();
      current = screen([element('@done', 'Done')]);
      return { ok: true, proven: false, executed: true };
    }
    const outcome = outcomes.shift() ?? 'ok';
    if (outcome !== 'ok') return outcome;
    context!.authorize();
    current = home();
    return { ok: true, proven: false, executed: true };
  };
  const notes: string[] = [];
  f.deps.note = (line) => notes.push(line);
  return { ...f, notes };
}

const refused = (code: string) => ({
  ok: false,
  proven: false,
  mutation: 'none' as const,
  error: `${code}: CANARY_RUNNER_DETAIL`,
});

test('a LogBox Dismiss refused before any gesture is observed again and pressed again', async () => {
  const f = logboxApp([refused('FOCUS_TARGET_OCCLUDED'), 'ok']);
  const result = await runPlan(tapPlan(), f.deps);
  assert.equal(result.verdict, 'PASS');
  assert.deepEqual(f.actions, ['press @lbdismiss', 'press @lbdismiss', 'press @settings']);
  const rows = result.steps.filter((row) => row.retryCause === 'DEV_REDBOX');
  assert.deepEqual(
    rows.map((row) => row.devError),
    [
      { variant: 'logbox', dismissal: 1 },
      { variant: 'logbox', dismissal: 2 },
    ],
  );
  assert.match(rows[0].reason!, /refused before any gesture \(FOCUS_TARGET_OCCLUDED\) \(1 of 3\)/);
  assert.deepEqual(
    f.notes.filter((n) => n.startsWith('dev-error-dismiss-failed=')),
    ['dev-error-dismiss-failed=FOCUS_TARGET_OCCLUDED'],
  );
  assert.ok(!JSON.stringify(result).includes('CANARY'));
});

test('a LogBox Dismiss refused on every attempt stops at the bound and names the runner code', async () => {
  const f = logboxApp([
    refused('FOCUS_TARGET_OCCLUDED'),
    refused('FOCUS_TARGET_OCCLUDED'),
    refused('FOCUS_TARGET_OCCLUDED'),
  ]);
  const result = await runPlan(tapPlan(), f.deps);
  assert.equal(result.verdict, 'REFUSED');
  assert.equal(result.code, 'DEV_REDBOX_DISMISS_FAILED');
  assert.match(result.message, /runner refused: FOCUS_TARGET_OCCLUDED$/);
  assert.deepEqual(f.actions, ['press @lbdismiss', 'press @lbdismiss', 'press @lbdismiss']);
  assert.deepEqual(
    result.steps
      .filter((row) => row.retryCause === 'DEV_REDBOX')
      .map((row) => row.devError?.dismissal),
    [1, 2],
  );
  assert.ok(!JSON.stringify(result).includes('CANARY'));
});

test('a LogBox Dismiss failure that may have run a gesture is refused at once with its code', async () => {
  const f = logboxApp([{ ok: false, proven: false, error: 'ACTION_OUTCOME_UNCERTAIN: CANARY' }]);
  const result = await runPlan(tapPlan(), f.deps);
  assert.equal(result.verdict, 'REFUSED');
  assert.equal(result.code, 'DEV_REDBOX_DISMISS_FAILED');
  assert.match(result.message, /runner refused: ACTION_OUTCOME_UNCERTAIN$/);
  assert.deepEqual(f.actions, ['press @lbdismiss']);
  assert.ok(!JSON.stringify(result).includes('CANARY'));
});

test('an overlay refusal message does not repeat its own code', async () => {
  const f = app(home(), { pressed: overlay() });
  const result = await runPlan(tapPlan(), f.deps);
  assert.equal(result.verdict, 'REFUSED');
  assert.equal(result.code, 'DEV_REDBOX_ACTION_UNCERTAIN');
  assert.ok(!result.message.startsWith('DEV_REDBOX_'), result.message);
});

const MOVED =
  'TARGET_MOVED_BEFORE_DISPATCH: target moved before dispatch (retained 0.0,800.0,201.0,48.0 (Other, label 7 chars, no id); live 0.0,766.5,201.0,48.0 (Other, label 7 chars, no id); labels match, ids match; delta 0.0,-33.5,0.0,0.0; tolerance 1.0); no tap or typing was performed. CANARY_TAIL';
const movedGeometryOfLogBox = {
  retained: [0, 800, 201, 48],
  live: [0, 766.5, 201, 48],
  delta: [0, -33.5, 0, 0],
  path: 'label',
};

test('a LogBox Dismiss refused as moved is not retried and refuses with the runner geometry', async () => {
  const f = logboxApp([{ ok: false, proven: false, mutation: 'none', error: MOVED }]);
  const result = await runPlan(tapPlan(), f.deps);
  assert.equal(result.verdict, 'REFUSED');
  assert.equal(result.code, 'DEV_REDBOX_DISMISS_FAILED');
  assert.match(result.message, /runner refused: TARGET_MOVED_BEFORE_DISPATCH$/);
  assert.deepEqual(f.actions, ['press @lbdismiss']);
  const terminal = result.steps.at(-1)!;
  assert.equal(terminal.outcome, 'fail');
  assert.deepEqual(terminal.devError, {
    variant: 'logbox',
    dismissal: 1,
  });
  assert.deepEqual(
    f.notes.filter((n) => n.startsWith('dev-error-dismiss-failed=')),
    [
      `dev-error-dismiss-failed=TARGET_MOVED_BEFORE_DISPATCH moved=${JSON.stringify(movedGeometryOfLogBox)}`,
    ],
  );
  assert.ok(!JSON.stringify(result).includes('CANARY'));
});

test('a LogBox Dismiss whose dispatch throws a moved-target refusal is not retried', async () => {
  const f = logboxApp([]);
  f.deps.press = async (ref) => {
    f.actions.push(`press ${ref}`);
    throw new QaDispatchError('TARGET_MOVED_BEFORE_DISPATCH');
  };
  const result = await runPlan(tapPlan(), f.deps);
  assert.equal(result.verdict, 'REFUSED');
  assert.equal(result.code, 'DEV_REDBOX_DISMISS_FAILED');
  assert.deepEqual(f.actions, ['press @lbdismiss']);
});

test('a RedBox Dismiss refused as moved logs its geometry and is pressed again', async () => {
  const f = app(overlay());
  const notes: string[] = [];
  f.deps.note = (line) => notes.push(line);
  const press = f.deps.press;
  let refusedOnce = false;
  f.deps.press = async (ref, context) => {
    if (ref === '@dismiss' && !refusedOnce) {
      refusedOnce = true;
      f.actions.push(`press ${ref}`);
      return {
        ok: false,
        proven: false,
        mutation: 'none',
        error: MOVED.replaceAll('no id', 'has id'),
      };
    }
    return press(ref, context);
  };
  const result = await runPlan(tapPlan(), f.deps);
  assert.equal(result.verdict, 'PASS');
  assert.deepEqual(f.actions, ['press @dismiss', 'press @dismiss', 'press @settings']);
  const first = result.steps.find((row) => row.retryCause === 'DEV_REDBOX')!;
  assert.deepEqual(first.devError, {
    variant: 'redbox',
    dismissal: 1,
  });
  assert.deepEqual(
    notes.filter((n) => n.startsWith('dev-error-dismiss-failed=')),
    [
      `dev-error-dismiss-failed=TARGET_MOVED_BEFORE_DISPATCH moved=${JSON.stringify({ ...movedGeometryOfLogBox, path: 'identifier' })}`,
    ],
  );
  assert.ok(!JSON.stringify(result).includes('CANARY'));
});
