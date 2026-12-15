// A same-label candidate holding one chain of same-label controls is the innermost one; two branches stay ambiguous.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { captureScreen } from '../../../dist/qa/capture.js';
import { prepareTarget } from '../../../dist/qa/resolve.js';
import type { Screen } from '../../../dist/qa/screen.js';
import type { ReactHostEvidence } from '../../../dist/qa/screen.js';
import { parsePlan } from '../../../dist/qa/plan.js';
import { runPlan } from '../../../dist/qa/walker.js';
import { nativeCapture } from './platform-presence-fixtures.ts';
import { scriptedJudge, walker } from './judgment-fixtures.ts';

type Rect = { x: number; y: number; width: number; height: number };
interface Spec {
  type: string;
  label?: string;
  id?: string;
  rect: Rect;
  // Index into the spec list; absent means the window.
  parent?: number;
  hittable?: boolean;
  enabled?: boolean;
  // The React host behind this node, with or without its own press handler.
  host?: { press: boolean };
}

const OUTER: Rect = { x: 217, y: 62, width: 185, height: 56 };
const INNER: Rect = { x: 341, y: 70, width: 40, height: 40 };

// The recorded shape: a header item wrapping an icon button, both labelled "Close".
const recorded = (
  outerPress = false,
  ids: [string, string] | null = ['header-close', 'close-icon'],
): Spec[] => [
  {
    type: 'Button',
    label: 'Close',
    rect: OUTER,
    host: { press: outerPress },
    ...(ids ? { id: ids[0] } : {}),
  },
  {
    type: 'Button',
    label: 'Close',
    rect: INNER,
    parent: 0,
    host: { press: true },
    ...(ids ? { id: ids[1] } : {}),
  },
];

async function capture(specs: Spec[], hosts = true): Promise<Screen> {
  const base = nativeCapture();
  const presence = (index: number) => ({
    ...base.nodes[1].presence,
    nodeIndex: index,
  });
  const nodes: Record<string, unknown>[] = [
    base.nodes[0],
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
  ];
  specs.forEach((spec, i) => {
    const index = i + 2;
    const parentIndex = spec.parent === undefined ? 1 : spec.parent + 2;
    nodes.push({
      ref: `@e${index}`,
      index,
      depth: (nodes[parentIndex].depth as number) + 1,
      parentIndex,
      type: spec.type,
      ...(spec.label ? { label: spec.label } : {}),
      ...(spec.id ? { identifier: spec.id } : {}),
      enabled: spec.enabled ?? true,
      hittable: spec.hittable ?? true,
      rect: spec.rect,
      presence: presence(index),
    });
  });
  base.nodes = nodes as typeof base.nodes;
  base.snapshotVerdict.nodeCount = nodes.length;
  const hostOf = new Map<number, number>();
  const evidence: ReactHostEvidence = {
    complete: true,
    hosts: [],
    typography: {
      version: 1,
      complete: true,
      durationMs: 1,
      coordinateSpace: 'window-points',
      nodes: [],
    },
  };
  specs.forEach((spec, i) => {
    if (!spec.host) return;
    let parent: number | undefined = spec.parent;
    while (parent !== undefined && !hostOf.has(parent)) parent = specs[parent].parent;
    const hostIndex = evidence.hosts.length;
    hostOf.set(i, hostIndex);
    evidence.hosts.push({
      ...(spec.id ? { testID: spec.id } : {}),
      role: null,
      roleSource: 'none',
      capabilities: spec.host.press ? { press: true } : {},
    });
    evidence.typography!.nodes.push({
      hostIndex,
      parentHostIndex: parent === undefined ? null : hostOf.get(parent)!,
      rootIndex: 0,
      hostType: 'RCTView',
      rect: spec.rect,
      text: { kind: 'none' },
    });
  });
  return captureScreen({
    appId: 'com.test',
    native: async () => base,
    react: async () => ({
      interactive: [],
      ...(hosts ? { hostEvidence: evidence } : {}),
      verdict: { state: 'ok', path: 'interactive', complete: hosts },
    }),
  });
}

const tap = (quoted = 'Close', exact?: 'id' | 'text') => ({
  kind: 'press' as const,
  target: { phrase: quoted, quoted, ...(exact ? { exact } : {}) },
});

function ambiguous(result: ReturnType<typeof prepareTarget>): string {
  assert.ok('refuse' in result && result.refuse === 'TARGET_AMBIGUOUS', JSON.stringify(result));
  return result.reason;
}

test('the recorded Close wrapper without its own press handler collapses to the inner button', async () => {
  const screen = await capture(recorded());
  for (const exact of [undefined, 'text'] as const) {
    const result = prepareTarget(tap('Close', exact), screen);
    assert.ok('ref' in result, JSON.stringify(result));
    assert.equal(result.ref, '@e3');
    assert.deepEqual(result.collapsed, [{ ref: '@e2', kind: 'button', frame: OUTER, into: '@e3' }]);
  }
});

function resolvesToInner(result: ReturnType<typeof prepareTarget>, outer = '@e2', inner = '@e3') {
  assert.ok('ref' in result, JSON.stringify(result));
  assert.equal(result.ref, inner);
  assert.deepEqual(
    result.collapsed?.map(({ ref, into }) => [ref, into]),
    [[outer, inner]],
  );
}

// A plain view is no control: it collapses only as a wrapper proven handlerless and holding nothing but the chain.
const plainWrapper = (): Spec[] =>
  recorded().map((spec, i) => (i === 0 ? { ...spec, type: 'Other' } : spec));

test('a plain wrapper proven handlerless and holding only the inner control collapses into it', async () => {
  const screen = await capture(plainWrapper());
  assert.notEqual(screen.elements.find((e) => e.ref === '@e2')?.semantic?.press, 'supported');
  resolvesToInner(prepareTarget(tap(), screen));
});

test('a plain wrapper holding other content, or without React host evidence, stays ambiguous', async () => {
  const caption: Spec = {
    type: 'StaticText',
    label: 'Done',
    rect: { x: 225, y: 70, width: 60, height: 40 },
    parent: 0,
  };
  for (const screen of [
    await capture([...plainWrapper(), caption]),
    await capture(plainWrapper(), false),
  ]) {
    const result = prepareTarget(tap(), screen);
    assert.match(ambiguous(result), /nested inside candidate 1/);
    assert.ok('refuse' in result && !result.collapsed, JSON.stringify(result));
  }
});

test('a plain view whose React host handles presses is a control and collapses into the inner one', async () => {
  resolvesToInner(
    prepareTarget(
      tap(),
      await capture(
        plainWrapper().map((spec, i) => (i === 0 ? { ...spec, host: { press: true } } : spec)),
      ),
    ),
  );
});

test('the no-id pair resolves to the inner control', async () => {
  resolvesToInner(prepareTarget(tap(), await capture(recorded(false, null))));
});

test('a testID shared by the pair resolves an id target to the inner control', async () => {
  resolvesToInner(
    prepareTarget(tap('close', 'id'), await capture(recorded(false, ['close', 'close']))),
  );
});

test('without React host evidence the nested pair resolves to the inner control', async () => {
  resolvesToInner(prepareTarget(tap(), await capture(recorded(), false)));
});

test('an outer control with its own press handler still resolves to the inner one', async () => {
  resolvesToInner(prepareTarget(tap(), await capture(recorded(true))));
  resolvesToInner(prepareTarget(tap(), await capture(recorded(true, null))));
});

// The recorded pop-up: a full-screen backdrop button and the X inside it, both "Close", no testIDs.
test('a full-screen backdrop holding content and an inner X resolves to the X', async () => {
  const screen = await capture([
    {
      type: 'Button',
      label: 'Close',
      rect: { x: 0, y: 0, width: 400, height: 800 },
      host: { press: true },
    },
    {
      type: 'Button',
      label: 'Close',
      rect: { x: 348, y: 49, width: 40, height: 40 },
      parent: 0,
      host: { press: true },
    },
    {
      type: 'StaticText',
      label: 'Something new',
      rect: { x: 40, y: 600, width: 320, height: 40 },
      parent: 0,
    },
    {
      type: 'Button',
      label: 'Continue',
      rect: { x: 16, y: 700, width: 368, height: 48 },
      parent: 0,
      host: { press: true },
    },
  ]);
  resolvesToInner(prepareTarget(tap(), screen));
  resolvesToInner(prepareTarget(tap('Close', 'text'), screen));
});

// The Test App fixture: two stacked full-screen "Close" nodes above the X, no testIDs.
for (const top of ['Other', 'Button'])
  test(`two stacked full-screen Close nodes (${top} over Button) above the X resolve to the X`, async () => {
    const full = { x: 0, y: 0, width: 400, height: 800 };
    const screen = await capture([
      { type: top, label: 'Close', rect: full },
      { type: 'Button', label: 'Close', rect: full, parent: 0, host: { press: true } },
      {
        type: 'StaticText',
        label: 'Holiday offer',
        rect: { x: 40, y: 300, width: 320, height: 40 },
        parent: 1,
      },
      {
        type: 'Button',
        label: 'Close',
        rect: { x: 320, y: 391, width: 40, height: 40 },
        parent: 1,
        host: { press: true },
      },
    ]);
    const result = prepareTarget(tap(), screen);
    assert.ok('ref' in result, JSON.stringify(result));
    assert.equal(result.ref, '@e5');
    assert.ok(
      result.collapsed?.length && result.collapsed.every(({ into }) => into === '@e5'),
      JSON.stringify(result),
    );
  });

test('an outer control with any other content still resolves to the inner one', async () => {
  for (const sibling of [
    { type: 'Image', rect: { x: 225, y: 70, width: 40, height: 40 }, parent: 0 },
    {
      type: 'StaticText',
      label: 'Done',
      rect: { x: 270, y: 70, width: 60, height: 40 },
      parent: 0,
    },
    {
      type: 'Button',
      label: 'Help',
      rect: { x: 225, y: 70, width: 40, height: 40 },
      parent: 0,
      host: { press: true },
    },
  ] satisfies Spec[])
    resolvesToInner(prepareTarget(tap(), await capture([...recorded(), sibling])));
});

test('an inner control that a user cannot press never collapses, and never resolves to the outer', async () => {
  for (const change of [{ hittable: false }, { enabled: false }])
    ambiguous(
      prepareTarget(
        tap(),
        await capture(recorded().map((spec, i) => (i === 1 ? { ...spec, ...change } : spec))),
      ),
    );
  // Below the screen, the inner still strictly inside its outer: only the offscreen guard refuses.
  const below = await capture(
    recorded().map((spec) => ({ ...spec, rect: { ...spec.rect, y: spec.rect.y + 900 } })),
  );
  assert.equal(below.elements.find((e) => e.testID === 'close-icon')?.offscreen, true);
  const refused = prepareTarget(tap(), below);
  assert.ok('refuse' in refused, JSON.stringify(refused));
  // The outer still shows above the screen's bottom edge while its inner sits wholly below it.
  const straddling = await capture([
    { ...recorded()[0], rect: { x: 217, y: 700, width: 185, height: 180 } },
    { ...recorded()[1], rect: { x: 341, y: 820, width: 40, height: 40 } },
  ]);
  assert.equal(straddling.elements.find((e) => e.testID === 'close-icon')?.offscreen, true);
  assert.equal(straddling.elements.find((e) => e.testID === 'header-close')?.offscreen, false);
  assert.match(ambiguous(prepareTarget(tap(), straddling)), /nested inside candidate 1/);
});

test('geometry must prove the inner strictly inside the outer', async () => {
  for (const rect of [
    { ...INNER, x: 362 }, // touches the right edge
    { ...INNER, width: 0 },
    { ...INNER, x: 400 }, // spills past the outer
  ])
    ambiguous(
      prepareTarget(
        tap(),
        await capture(recorded().map((spec, i) => (i === 1 ? { ...spec, rect } : spec))),
      ),
    );
});

test('sibling ancestry is not nesting even when the frames enclose', async () => {
  const reason = ambiguous(
    prepareTarget(
      tap(),
      await capture(recorded().map((spec, i) => (i === 1 ? { ...spec, parent: undefined } : spec))),
    ),
  );
  assert.doesNotMatch(reason, /nested/);
});

test('a three-level chain of wrappers collapses to the innermost control', async () => {
  const screen = await capture([
    {
      type: 'Button',
      label: 'Close',
      id: 'bar',
      rect: { x: 200, y: 50, width: 200, height: 80 },
      host: { press: false },
    },
    { type: 'Button', label: 'Close', id: 'item', rect: OUTER, parent: 0, host: { press: false } },
    { type: 'Button', label: 'Close', id: 'icon', rect: INNER, parent: 1, host: { press: true } },
  ]);
  const result = prepareTarget(tap(), screen);
  assert.ok('ref' in result, JSON.stringify(result));
  assert.equal(result.ref, '@e4');
  assert.deepEqual(
    result.collapsed?.map(({ ref, into }) => [ref, into]),
    [
      ['@e3', '@e4'],
      ['@e2', '@e4'],
    ],
  );
});

test('a collapsed pair beside a third same-label control stays ambiguous and keeps the collapse', async () => {
  const screen = await capture([
    ...recorded(),
    {
      type: 'Button',
      label: 'Close',
      id: 'footer-close',
      rect: { x: 20, y: 700, width: 100, height: 40 },
      host: { press: true },
    },
  ]);
  const result = prepareTarget(tap(), screen);
  ambiguous(result);
  const collapsed = [{ ref: '@e2', kind: 'button', frame: OUTER, into: '@e3' }];
  assert.ok('refuse' in result);
  assert.deepEqual(result.collapsed, collapsed);
  // A live read that rules out the third control resolves to the inner, still recording the collapse.
  const w = walker(
    [],
    scriptedJudge(() => assert.fail('exact targets are model-free')),
  );
  w.deps.captureScreen = async () => {
    screen.nativeGeneration = 7;
    return screen;
  };
  w.deps.platform = 'ios';
  w.deps.hitProbe = async (ref) => (ref === '@e4' ? 'not-hittable' : 'hittable');
  const run = await runPlan(parsePlan('1. Tap "Close"').blocks!, w.deps);
  assert.deepEqual(w.actions, ['press @e3']);
  const row = ('steps' in run ? run.steps : []).find((r) => r.line === 1);
  assert.deepEqual(row?.collapsed, collapsed);
  assert.deepEqual(
    row?.candidateExclusions?.map(({ ref, reason }) => [ref, reason]),
    [['@e4', 'not-hittable']],
  );
});

for (const [name, keyboardHidden, drags] of [
  ['clearance and identity binding', false, 1],
  // Keyboard hidden, the "Close" in no scroll area: the clearance drag is withheld (AI-474).
  ['a withheld clearance drag and identity binding', true, 0],
] as const)
  for (const terminal of ['pass', 'refuse', 'retry'] as const) {
    test(`collapse and exclusion receipts survive ${name} (${terminal})`, async () => {
      const screen = await capture([
        ...recorded(),
        {
          type: 'Button',
          label: 'Close',
          id: 'footer-close',
          rect: { x: 20, y: 700, width: 100, height: 40 },
          host: { press: true },
        },
      ]);
      screen.nativeGeneration = 7;
      // An unknown keyboard state keeps today's clearance drag, whose receipts this case covers.
      if (!keyboardHidden) delete screen.keyboardVisible;
      const w = walker(
        [screen],
        scriptedJudge(() => assert.fail('exact targets are model-free')),
      );
      w.deps.platform = 'ios';
      w.deps.hitProbe = async (ref) => (ref === '@e4' ? 'not-hittable' : 'hittable');
      let presses = 0;
      w.deps.press = async (ref) => {
        w.actions.push(`press ${ref}`);
        presses += 1;
        if (presses === 1 || terminal === 'refuse')
          return {
            ok: false,
            proven: false,
            mutation: 'none',
            error: 'FOCUS_TARGET_OCCLUDED: the tap point is covered',
          };
        if (terminal === 'retry' && presses === 2)
          return { ok: false, proven: false, mutation: 'none', error: 'press was not dispatched' };
        return { ok: true, proven: true };
      };
      const run = await runPlan(parsePlan('1. Tap "Close"').blocks!, w.deps);
      assert.equal(run.verdict, terminal === 'pass' ? 'PASS' : 'FAIL');
      assert.equal(presses, 2);
      assert.equal(w.actions.filter((action) => action.startsWith('scroll ')).length, drags);
      const rows = ('steps' in run ? run.steps : []).filter((row) => row.line === 1);
      assert.ok(rows.length > 0);
      if (terminal === 'retry') {
        assert.ok(rows.every((row) => row.outcome !== 'retry'));
        assert.match(run.failure?.seen ?? '', /The original action was never sent/);
        assert.ok(rows.every((row) => !row.collapsed && !row.candidateExclusions));
        return;
      }
      for (const row of rows) {
        assert.deepEqual(row.collapsed, [
          { ref: '@e2', kind: 'button', frame: OUTER, into: '@e3' },
        ]);
        assert.deepEqual(
          row.candidateExclusions?.map(({ ref, reason }) => [ref, reason]),
          [['@e4', 'not-hittable']],
        );
      }
    });
  }

test('two same-label inner branches stay ambiguous and collapse nothing', async () => {
  const result = prepareTarget(
    tap(),
    await capture([
      ...recorded(),
      {
        type: 'Button',
        label: 'Close',
        id: 'second-icon',
        rect: { ...INNER, x: 230 },
        parent: 0,
        host: { press: true },
      },
    ]),
  );
  ambiguous(result);
  assert.ok('refuse' in result && !result.collapsed, JSON.stringify(result));
});

test('two separate same-label controls side by side stay ambiguous and press nothing', async () => {
  const sideBySide = (x: number): Spec => ({
    type: 'Button',
    label: 'Close',
    rect: { x, y: 70, width: 40, height: 40 },
    host: { press: true },
  });
  const screen = await capture([sideBySide(40), sideBySide(320)]);
  const result = prepareTarget(tap(), screen);
  assert.match(
    ambiguous(result),
    /candidates: button no-id frame=40,70,40,40 native; button no-id frame=320,70,40,40 native/,
  );
  assert.ok('refuse' in result && !result.collapsed);
  const w = walker(
    [],
    scriptedJudge(() => assert.fail('exact targets are model-free')),
  );
  w.deps.captureScreen = async () => screen;
  await runPlan(parsePlan('1. Tap "Close"').blocks!, w.deps);
  assert.deepEqual(w.actions, []);
});

test('capture order does not change the collapse', async () => {
  // A parent always precedes its children, so permute the pair against identified siblings, native and React alike.
  const sibling = (id: string, y: number): Spec => ({
    type: 'Button',
    label: id,
    id,
    rect: { x: 20, y, width: 100, height: 40 },
    host: { press: true },
  });
  const pair = recorded();
  const orders: Spec[][][] = [
    [pair, [sibling('back', 70)], [sibling('help', 700)]],
    [[sibling('back', 70)], pair, [sibling('help', 700)]],
    [[sibling('back', 70)], [sibling('help', 700)], pair],
  ];
  for (const groups of orders) {
    const specs: Spec[] = [];
    for (const group of groups) {
      const offset = specs.length;
      specs.push(
        ...group.map((spec) =>
          spec.parent === undefined ? spec : { ...spec, parent: spec.parent + offset },
        ),
      );
    }
    const result = prepareTarget(tap(), await capture(specs));
    assert.ok('ref' in result, JSON.stringify(result));
    assert.equal(result.element.testID, 'close-icon');
    assert.deepEqual(
      result.collapsed?.map(({ ref, into }) => [ref, into]),
      [[`@e${specs.indexOf(specs.find((s) => s.id === 'header-close')!) + 2}`, result.ref]],
    );
  }
});

for (const [name, specs] of [
  ['identified', recorded()],
  ['no-id, outer with its own press handler', recorded(true, null)],
] as const)
  test(`the walk presses only the inner control and records the collapse on the step row (${name})`, async () => {
    const w = walker(
      [],
      scriptedJudge(() => assert.fail('exact targets are model-free')),
    );
    w.deps.captureScreen = () => capture(specs);
    const result = await runPlan(parsePlan('1. Tap "Close"').blocks!, w.deps);
    assert.deepEqual(w.actions, ['press @e3']);
    const row = ('steps' in result ? result.steps : []).find((r) => r.line === 1);
    assert.deepEqual(row?.collapsed, [{ ref: '@e2', kind: 'button', frame: OUTER, into: '@e3' }]);
    assert.deepEqual(w.rows.at(-1)?.collapsed, row?.collapsed, 'the streamed row carries it too');
  });

for (const rejected of ['@e2', '@e3']) {
  test(`a live rejection of nested candidate ${rejected} cannot select its counterpart`, async () => {
    const screen = await capture([
      { ...recorded()[0], rect: { x: 217, y: 700, width: 185, height: 180 } },
      { ...recorded()[1], rect: { x: 341, y: 820, width: 40, height: 40 } },
      {
        type: 'Button',
        label: 'Close',
        id: 'footer-close',
        rect: { x: 20, y: 500, width: 100, height: 40 },
        host: { press: true },
      },
    ]);
    screen.nativeGeneration = 7;
    const w = walker(
      [],
      scriptedJudge(() => assert.fail('exact targets are model-free')),
    );
    w.deps.captureScreen = async () => screen;
    w.deps.platform = 'ios';
    w.deps.hitProbe = async (ref) =>
      ref === rejected || ref === '@e4' ? 'not-hittable' : 'hittable';
    const result = await runPlan(parsePlan('1. Tap "Close"').blocks!, w.deps);
    assert.deepEqual(w.actions, []);
    const row = ('steps' in result ? result.steps : []).find((r) => r.line === 1);
    assert.match(String(row?.reason), /TARGET_AMBIGUOUS/);
    assert.deepEqual(
      row?.candidateExclusions?.map(({ ref }) => ref),
      ['@e4'],
    );
  });
}
