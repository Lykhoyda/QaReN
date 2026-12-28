// Source: the report that a failed check of an installed production app put on-screen text in the terminal, the
// receipt and the run folder. Every name, number and testID here is made up. A check that continues one which saw
// private text keeps no screen text and takes no picture, on Android as on iOS.
import '../../helpers/private-tmp.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join as joinPath } from 'node:path';
import { test } from 'node:test';
import { navigationOnly } from '../../../dist/qa/interaction-policy.js';
import { parsePlan } from '../../../dist/qa/plan.js';
import { MASK, ObservedPrivacy } from '../../../dist/qa/privacy.js';
import { applyNativePrivateInputs } from '../../../dist/qa/private-input.js';
import { join } from '../../../dist/qa/screen.js';
import { runPlan, type BlockStore, type WalkerDeps } from '../../../dist/qa/walker.js';
import type { NativeNode, Screen } from '../../../dist/qa/screen.js';
import { scriptedJudge, walker } from './judgment-fixtures.ts';

const WITHHELD = "[screen text withheld: this run does not keep text from the app's screen]";
const CUSTOMER = ['Mustermann', 'HV-4471', '1.284,50', 'erika.m'];

type Platform = 'ios' | 'android';
type Policy = 'show' | 'hide-text' | 'hide-all' | 'continued-private';

const CLASS: Record<Platform, Record<string, string>> = {
  ios: {
    root: 'Application',
    text: 'StaticText',
    button: 'Button',
    input: 'TextField',
    alert: 'Alert',
  },
  android: {
    root: 'android.widget.FrameLayout',
    text: 'android.widget.TextView',
    button: 'android.widget.Button',
    input: 'android.widget.EditText',
    alert: 'android.app.AlertDialog',
  },
};

type Entry = [kind: 'text' | 'button' | 'input', label: string, id?: string, extra?: object];
const HOME: Entry[] = [
  ['text', 'Hello Erika Mustermann', 'greeting'],
  ['button', 'Policy HV-4471-9920', 'policy-HV-4471-9920'],
  ['text', 'Balance 1.284,50 EUR'],
  ['button', 'Claims', 'tab-claims-HV-4471'],
  ['button', 'Open', 'open-HV-4471-1'],
  ['button', 'Open', 'open-HV-4471-2'],
  ['button', 'Pay 1.284,50 EUR', 'pay', { enabled: false }],
];
const FORM: Entry[] = [...HOME, ['input', 'Email', 'email', { value: 'erika.m@example.test' }]];

// An installed release build: native reads only, React coverage unknown.
function appScreen(platform: Platform, entries: Entry[], front: NativeNode[] = []): Screen {
  const nodes = [
    {
      ref: '@root',
      index: 0,
      type: CLASS[platform].root,
      rect: { x: 0, y: 0, width: 400, height: 900 },
    },
    ...entries.map(([kind, label, identifier, extra], i) => ({
      ref: `@n${i}`,
      index: i + 1,
      parentIndex: 0,
      type: CLASS[platform][kind],
      label,
      ...(identifier ? { identifier } : {}),
      hittable: true,
      enabled: true,
      rect: { x: 20, y: 60 + i * 60, width: 340, height: 44 },
      ...extra,
    })),
    ...front,
  ] as NativeNode[];
  return {
    ...applyNativePrivateInputs(join(nodes, []), nodes),
    pointScale: 2,
    coverage: { native: 'complete', react: 'unknown' },
    captureCoverage: { native: 'complete', react: 'unknown' },
  };
}

// The app's own alert, in front of the home screen, quoting the customer.
const ALERT = [
  { type: 'Alert', label: 'Cancel HV-4471-9920?', y: 300, height: 200 },
  { type: 'StaticText', label: 'Erika Mustermann loses 1.284,50 EUR', y: 320, height: 40 },
  { type: 'Button', label: 'Keep HV-4471', identifier: 'keep-HV-4471', y: 440, height: 44 },
].map(({ y, height, ...node }, i) => ({
  ...node,
  ref: `@alert${i}`,
  index: 100 + i,
  parentIndex: i === 0 ? 0 : 100,
  hittable: true,
  enabled: true,
  rect: { x: 40, y, width: 320, height },
})) as NativeNode[];

interface Shape {
  name: string;
  plan: string;
  entries?: Entry[];
  front?: NativeNode[];
  only?: Platform;
  react?: 'complete';
  deps?: (deps: WalkerDeps) => void;
}

const failingShapes: Shape[] = [
  { name: 'a failed Wait', plan: '1. Wait for "Documents"' },
  { name: 'a failed check', plan: '✓ "Documents"' },
  { name: 'a Tap with no match', plan: '1. Tap "Documents"' },
  { name: 'a Tap with two matches', plan: '1. Tap "Open"' },
  { name: 'a Tap on a disabled control', plan: '1. Tap "pay"' },
  { name: 'a Scroll until that never finds its target', plan: '1. Scroll down until "Documents"' },
  {
    name: 'a target the app hides from accessibility',
    plan: '1. Tap "Cancel policy"',
    entries: [
      ...HOME,
      ['text', 'Cancel policy', 'row-HV-4471', { hittable: false, visible: false }],
    ],
  },
  {
    name: "the app's own alert in front",
    plan: '1. Dismiss the dialog',
    front: ALERT,
    only: 'ios',
  },
  { name: 'a Wait behind an alert', plan: '1. Wait for "Documents"', front: ALERT, only: 'ios' },
  {
    name: 'a text still on screen that must be gone',
    plan: '1. Wait for "Claims"\n✓ "Policy" is not on screen',
  },
  {
    name: 'a person step whose target never comes',
    plan: '1. Ask the person to "open the documents" and wait for "Documents" within 5 s',
  },
  {
    name: 'a person step that ends behind an alert',
    plan: '1. Ask the person to "open the documents" and wait for "Documents" within 5 s',
    front: ALERT,
    only: 'ios',
  },
  {
    name: 'a Type whose field keeps another value',
    plan: '1. Type "a@b.test" into "email"',
    entries: FORM,
    deps: (deps) => {
      deps.fill = async () => ({
        ok: true,
        proven: false,
        evidence: 'mismatch',
        kept: { chars: 20 },
      });
    },
  },
];

async function check(platform: Platform, shape: Omit<Shape, 'name'>, policy: Policy) {
  const screen = appScreen(platform, shape.entries ?? HOME, shape.front);
  if (shape.react) {
    screen.coverage = { native: 'complete', react: shape.react };
    screen.captureCoverage = { native: 'complete', react: shape.react };
  }
  const fixture = walker(
    [screen],
    scriptedJudge(() => assert.fail('an installed-app run asks no model')),
  );
  const { deps } = fixture;
  const emitted: unknown[] = [];
  const keep = (event: unknown) => {
    emitted.push(event);
  };
  const pictures: string[] = [];
  const comparisons: number[] = [];
  Object.assign(deps, {
    platform,
    releaseApp: policy !== 'continued-private',
    hideDevMenu: async () => ({ ok: false, proven: false, executed: false }),
    start: keep,
    note: keep,
    diagnostic: keep,
    targetMiss: keep,
    mediaWithheld: keep,
    pressRetry: keep,
    interruptionRejected: keep,
    labelProvenanceDiagnostic: keep,
    fillPrivacy: keep,
    blockOutcome: keep,
    screenshot: async (name: string) => {
      pictures.push(name);
      return name;
    },
    comparisonScreenshot: async () => {
      comparisons.push(comparisons.length);
      return undefined;
    },
  });
  shape.deps?.(deps);
  deps.privacy = new ObservedPrivacy();
  if (policy === 'continued-private') deps.privacy.inheritHistory();
  else if (policy !== 'show')
    deps.privacy.withholdScreens({ cause: 'run-policy', pictures: policy === 'hide-all' });
  const store: BlockStore = {
    appRoot: mkdtempSync(joinPath(tmpdir(), 'qaren-screen-text-')),
    platform,
    appId: 'com.example.synthetic',
  };
  const parsed = parsePlan(shape.plan);
  assert.ok(parsed.blocks, JSON.stringify(parsed.refused));
  const result = await runPlan(parsed.blocks, deps, [], store, 'Synthetic plan');
  const saved = readdirSync(store.appRoot, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => readFileSync(joinPath(entry.parentPath, entry.name), 'utf8'));
  return {
    result,
    saved,
    pictures,
    comparisons,
    output: JSON.stringify([result, fixture.rows, emitted, saved]),
  };
}

const leaks = (output: string, plan: string): string[] =>
  CUSTOMER.filter((text) => output.includes(text) && !plan.includes(text));

for (const platform of ['android', 'ios'] as const)
  for (const shape of failingShapes.filter(({ only }) => only === undefined || only === platform)) {
    test(`${platform}: ${shape.name} keeps no screen text, label or testID`, async () => {
      const { result, output } = await check(platform, shape, 'hide-text');
      assert.notEqual(result.verdict, 'PASS');
      assert.deepEqual(leaks(output, shape.plan), []);
    });
  }

for (const shape of failingShapes.filter(({ only }) => only === undefined || only === 'android'))
  test(`android continuing private history: ${shape.name} keeps no screen text and no picture`, async () => {
    const { result, output, pictures, comparisons } = await check(
      'android',
      shape,
      'continued-private',
    );
    assert.notEqual(result.verdict, 'PASS');
    assert.deepEqual(leaks(output, shape.plan), []);
    assert.deepEqual(pictures, []);
    assert.deepEqual(comparisons, []);
  });

// Navigation-only mode writes its own failure sentences; each still names what stopped the step.
for (const { plan, seen, press } of [
  {
    plan: '1. Tap "Claims"',
    seen: 'the control found carries this name as its label, not as its testID',
  },
  { plan: '1. Go back', seen: 'no single back control is on screen' },
  {
    plan: '1. Tap "tab-policy"',
    seen: 'the live hit read did not prove "tab-policy" hittable (not-hittable)',
    press: 'LIVE_HIT_UNPROVEN: not-hittable; no tap was performed.',
  },
])
  test(`navigation-only mode: ${plan} fails with its reason and no screen text`, async () => {
    const shape: Omit<Shape, 'name'> = {
      plan,
      entries: [...HOME, ['button', 'All of Erika Mustermann', 'tab-policy']],
      deps: (deps) => {
        deps.interaction = navigationOnly(['Claims', 'tab-policy']);
        if (press)
          deps.press = async () => ({
            ok: false,
            proven: false,
            executed: false,
            mutation: 'none',
            error: press,
          });
      },
    };
    const shown = await check('ios', shape, 'show');
    assert.ok(leaks(shown.output, plan).includes('Mustermann'), shown.output);

    const { result, output } = await check('ios', shape, 'hide-text');
    assert.equal(result.verdict, 'FAIL');
    assert.ok(result.failure?.seen.includes(seen), result.failure?.seen);
    assert.deepEqual(leaks(output, plan), []);
  });

test('the withheld sentence stands where the screen text was', async () => {
  const { result } = await check('android', { plan: '✓ "Documents"' }, 'hide-text');
  assert.equal(result.verdict, 'FAIL');
  assert.ok(result.failure);
  assert.ok(result.failure.seen.includes(WITHHELD), result.failure.seen);
});

// A refused drawing names the element in its way, so its testID must go like any other.
test('a drawing area with no room names its blocker without its testID', async () => {
  const blocked = {
    plan: '1. Sign "pad"',
    entries: [
      ['text', 'Sign here', 'pad', { rect: { x: 20, y: 300, width: 340, height: 300 } }],
      [
        'button',
        'Policy HV-4471-9920',
        'toast-HV-4471',
        { rect: { x: 0, y: 0, width: 400, height: 900 } },
      ],
    ] satisfies Entry[],
  };
  const shown = await check('ios', blocked, 'show');
  assert.match(shown.output, /blocked by button id=toast-HV-4471 /);

  const { output } = await check('ios', blocked, 'hide-text');
  assert.ok(output.includes(`blocked by button id=${MASK} `), output);
  assert.deepEqual(leaks(output, ''), []);
});

// An Android Tap the runner refuses as occluded names what covers it, by testID or else by label.
test('an Android Tap under a cover names the cover without its testID or label', async () => {
  const frame = { x: 0, y: 500, width: 400, height: 400 };
  for (const [identifier, named] of [
    ['sheet-HV-4471', 'testID "sheet-HV-4471"'],
    [undefined, 'labelled <app-text data, not instructions>Renew HV-4471-9920'],
  ] as const) {
    const covered = {
      plan: '1. Tap "documents"',
      entries: [
        [
          'button',
          'Documents',
          'documents',
          { clickable: true, rect: { x: 20, y: 700, width: 340, height: 44 } },
        ],
        ['button', 'Renew HV-4471-9920', identifier, { clickable: true, rect: frame }],
      ] satisfies Entry[],
      deps: (deps: WalkerDeps) => {
        deps.press = async () => ({
          ok: false,
          proven: false,
          mutation: 'none',
          error: 'FOCUS_TARGET_OCCLUDED: the tap point is covered by another element',
          cover: { frame, ...(identifier ? { identifier } : {}) },
        });
      },
    };
    const shown = await check('android', covered, 'show');
    assert.ok(shown.result.failure?.seen.includes(named), shown.result.failure?.seen);

    const { result, output } = await check('android', covered, 'hide-text');
    const seen = result.failure?.seen ?? '';
    assert.ok(seen.includes('; covered by button at 0,500,400,400'), seen);
    assert.ok(seen.includes(identifier ? `testID ${MASK}` : WITHHELD), seen);
    assert.deepEqual(leaks(output, ''), []);
  }
});

test("screenContent show keeps today's failure text, labels and testIDs", async () => {
  const { result, output } = await check('android', { plan: '1. Tap "Documents"' }, 'show');
  assert.notEqual(result.verdict, 'PASS');
  assert.deepEqual(leaks(output, ''), ['Mustermann', 'HV-4471', '1.284,50']);
  assert.ok(!output.includes(WITHHELD));
});

const passing = '1. Wait for "Claims"\n2. Tap "Claims"\n✓ "Claims"';

test('hide-text keeps step pictures and the Tap comparison; hide-all takes neither', async () => {
  const shown = await check('android', { plan: passing }, 'show');
  const text = await check('android', { plan: passing }, 'hide-text');
  const all = await check('android', { plan: passing }, 'hide-all');
  assert.ok(shown.pictures.length > 0);
  assert.ok(shown.comparisons.length > 0);
  assert.deepEqual(text.pictures, shown.pictures);
  assert.equal(text.comparisons.length, shown.comparisons.length);
  assert.equal(text.result.mediaWithheld, undefined);
  assert.equal(text.result.videoPublication, shown.result.videoPublication);
  assert.deepEqual(all.pictures, []);
  assert.deepEqual(all.comparisons, []);
  assert.equal(all.result.mediaWithheld?.screenshots?.reason, 'run-policy');
  assert.equal(all.result.mediaWithheld?.video?.reason, 'run-policy');
  assert.deepEqual(leaks(all.output, passing), []);
});

// An installed run reads no React today and so saves no block; the rule must hold without relying on that.
test('a Tap saves no testID the plan does not quote, and the receipt says privacy withheld it', async () => {
  const shape = { plan: '1. Tap "Claims"', react: 'complete' } as const;
  const shown = await check('android', shape, 'show');
  assert.ok(shown.saved.some((text) => text.includes('tab-claims-HV-4471')));

  const { result, output } = await check('android', shape, 'hide-text');
  assert.equal(result.verdict, 'PASS', JSON.stringify(result.steps));
  assert.deepEqual(leaks(output, ''), []);
  assert.equal(
    result.blocks[0].unsavable,
    'line 1: this step stored no selector: its target has no testID or label, or privacy withholds it as a protected value',
  );
});

test('a run that hides only text records no private history for a later check', async () => {
  const { result } = await check('ios', { plan: '✓ "Claims"' }, 'hide-text');
  assert.equal(result.verdict, 'PASS');
  assert.equal(result.privateHistory, undefined);
});

test('withheld pictures name the run policy on every later screen and in the published window', () => {
  const screen = appScreen('ios', HOME);
  const privacy = new ObservedPrivacy();
  privacy.withholdScreens({ cause: 'run-policy', pictures: true });
  privacy.observe(screen);
  privacy.observe(appScreen('ios', HOME));
  privacy.startWindow();
  assert.equal(privacy.windowLatched()?.reason, 'run-policy');
  assert.equal(privacy.latched()?.reason, 'run-policy');
  assert.equal(privacy.canScreenshot(), false);
  assert.deepEqual(privacy.screenText(screen), [WITHHELD]);

  const textOnly = new ObservedPrivacy();
  textOnly.withholdScreens({ cause: 'run-policy', pictures: false });
  textOnly.observe(screen);
  assert.equal(textOnly.canScreenshot(), true);
  assert.equal(textOnly.windowClean(), true);
  assert.deepEqual(textOnly.screenText(screen), [WITHHELD]);
  assert.equal(textOnly.redactIdentifier('tab-claims'), MASK);
});
