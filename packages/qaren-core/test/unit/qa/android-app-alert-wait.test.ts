import '../../helpers/private-tmp.ts';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  CaptureDeadline,
  captureScreen,
  type NativeObservation,
} from '../../../dist/qa/capture.js';
import * as captureApi from '../../../dist/qa/capture.js';
import { loadBlock, readBlock } from '../../../dist/qa/blocks.js';
import { parsePlan } from '../../../dist/qa/plan.js';
import { runPlan, walkBlock, WAIT_BUDGET_MS, type BlockStore } from '../../../dist/qa/walker.js';
import { scriptedJudge, walker } from './judgment-fixtures.ts';

const rect = { x: 0, y: 0, width: 400, height: 800 };
const alertRect = { x: 35, y: 250, width: 330, height: 240 };
const privateTitle = 'private fixture alert title';
const nodes = [
  { ref: '@app', index: 0, depth: 0, type: 'Application', rect },
  { ref: '@activity', index: 1, depth: 1, parentIndex: 0, type: 'Window', rect },
  {
    ref: '@underlay',
    index: 2,
    depth: 2,
    parentIndex: 1,
    type: 'android.widget.TextView',
    label: 'Behind alert',
    identifier: 'covered-id',
    visibleToUser: true,
    rect: { ...rect, height: 50 },
  },
  { ref: '@window', index: 3, depth: 1, parentIndex: 0, type: 'Window', rect: alertRect },
  {
    ref: '@title',
    index: 4,
    depth: 2,
    parentIndex: 3,
    type: 'android.widget.TextView',
    label: privateTitle,
    visibleToUser: true,
    rect: { ...alertRect, height: 40 },
  },
  {
    ref: '@keep',
    index: 5,
    depth: 2,
    parentIndex: 3,
    type: 'android.widget.Button',
    label: 'Keep editing',
    identifier: 'button2',
    visibleToUser: true,
    enabled: true,
    hittable: true,
    rect: { x: 60, y: 400, width: 110, height: 45 },
  },
  {
    ref: '@discard',
    index: 6,
    depth: 2,
    parentIndex: 3,
    type: 'android.widget.Button',
    label: 'Discard',
    identifier: 'button1',
    visibleToUser: true,
    enabled: true,
    hittable: true,
    rect: { x: 200, y: 400, width: 110, height: 45 },
  },
];

type Surface = (typeof nodes)[number][];
const appId = 'com.example.testapp';
const app = nodes.slice(0, 3);
const sole = [
  nodes[0],
  ...nodes.slice(3).map((node) => ({
    ...node,
    index: node.index - 2,
    parentIndex: node.parentIndex === 0 ? 0 : 1,
  })),
];
const close = [{ ...sole[0] }, { ...sole[1] }, { ...sole[3], index: 2, label: 'Close' }];
const name = 'a native alert from the app is in front';
const next = 'QaReN can retry the Wait once the app closes its alert and the target is visible.';
const absentWait = '1. Wait for "Missing" to appear';
const reactWait = '1. Wait for "react-behind-alert" to appear';

function observe(
  mark: unknown,
  tree = nodes,
  {
    reactTarget = '',
    presence,
    ...overrides
  }: {
    reactTarget?: string;
    presence?: 'eligible' | 'ineligible' | 'contradicted';
  } & Partial<NativeObservation> = {},
) {
  return captureScreen({
    appId,
    platformPresence: presence !== undefined,
    native: async (budget) => ({
      appAlertWindowIndex: mark,
      nodes:
        presence === 'eligible'
          ? tree.map((node) => ({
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
            }))
          : tree,
      normalizationDroppedNodes: 0,
      truncated: false,
      snapshotVerdict: { state: 'ok', refMapUpdated: true, nodeCount: tree.length, reasons: [] },
      ...(presence
        ? {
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
              complete: presence === 'eligible',
              ...(presence === 'ineligible'
                ? {
                    diagnostics: {
                      failure: { phase: 'initial-eligibility', reason: 'ineligible' },
                    },
                  }
                : presence === 'contradicted'
                  ? {
                      diagnostics: {
                        failure: { phase: 'revalidation', reason: 'enumeration-changed' },
                      },
                    }
                  : {}),
            },
          }
        : {}),
      ...overrides,
    }),
    react: async () => ({
      verdict: { state: 'ok', path: 'interactive', complete: true },
      hostEvidence: { hosts: [], complete: true },
      interactive: reactTarget ? [{ role: 'textinput', testID: reactTarget }] : [],
    }),
  });
}

type Screen = Awaited<ReturnType<typeof observe>>;
type Read = { at: number; presence: boolean; actionCount: number };
type Options = {
  read: (read: Read, count: number) => Screen;
  policy?: 'strict' | 'non-strict';
  store?: BlockStore;
  lateAfter?: number;
  firstSleepMs?: number;
  login?: boolean;
};

async function run(line: string, options: Options) {
  const fixture = walker(
    [],
    scriptedJudge(() => assert.fail('literal plan called Jev')),
  );
  fixture.deps.platform = 'android';
  fixture.deps.videoPolicy = options.policy;
  fixture.deps.hideDevMenu = async () => assert.fail('unexpected overlay action');
  fixture.deps.presenceUnavailable = true;
  if (options.firstSleepMs !== undefined) {
    const sleep = fixture.deps.sleep;
    let first = true;
    fixture.deps.sleep = async (ms) => {
      const elapsed = first ? options.firstSleepMs! : ms;
      first = false;
      await sleep(elapsed);
    };
  }
  const reads: Read[] = [];
  const shots: string[] = [];
  fixture.deps.captureScreen = async (input) => {
    const read = {
      at: fixture.deps.now(),
      presence: input?.platformPresence === true,
      actionCount: fixture.actions.length,
    };
    reads.push(read);
    if (options.lateAfter !== undefined && reads.length > options.lateAfter) {
      await fixture.deps.sleep(input?.budgetMs ?? WAIT_BUDGET_MS);
      throw new CaptureDeadline();
    }
    return options.read(read, reads.length);
  };
  fixture.deps.screenshot = async (file) => {
    shots.push(file);
    return file;
  };
  const blocks = parsePlan(line).blocks!;
  const result = options.login
    ? await walkBlock(blocks[0], fixture.deps, 0, [], undefined, undefined, { login: true })
    : await runPlan(blocks, fixture.deps, [], options.store);
  return { result, reads, shots, actions: fixture.actions, at: fixture.deps.now() };
}

function execution(result: Awaited<ReturnType<typeof run>>) {
  return {
    actions: result.actions,
    reads: result.reads,
    shots: result.shots,
    at: result.at,
    pass: !result.result.failure,
    ...('videoPublication' in result.result
      ? {
          video: result.result.videoPublication,
          nonStrict: result.result.nonStrictPublication,
          verdict: result.result.verdict,
        }
      : {}),
  };
}

function assertAlert(result: Awaited<ReturnType<typeof run>>) {
  assert.equal(result.result.failure?.subreason, 'app-alert-in-front');
  assert.equal(result.result.failure.seen, name);
  assert.equal(result.result.failure.suggestion, next);
  assert.doesNotMatch(JSON.stringify(result.result.failure.seen), new RegExp(privateTitle));
}

test('a valid marker attaches proof without changing the app screen', async () => {
  const plain = await observe(undefined, nodes, { reactTarget: 'react-behind-alert' });
  const marked = await observe(3, nodes, { reactTarget: 'react-behind-alert' });
  assert.deepEqual(marked, plain);
  assert.equal(marked.front, 'app');
  assert.ok(marked.elements.some(({ testID }) => testID === 'react-behind-alert'));
  assert.ok(marked.elements.some(({ testID }) => testID === 'covered-id'));
  assert.equal(captureApi.appAlertProven?.(marked), true);
  assert.equal(captureApi.appAlertProven?.(plain), false);
  assert.equal(captureApi.appAlertProven?.({ ...marked }), false);
  assert.equal(captureApi.appAlertProven?.(await observe(1, sole, { presence: 'eligible' })), true);
});

test('rejects malformed, displaced and incomplete alert provenance', async () => {
  const rejected = [
    ...(await Promise.all([undefined, '3', 1, 0, 3.5, 5, 101].map((mark) => observe(mark)))),
    await observe(3, nodes, { truncated: true }),
    await observe(3, nodes, { presence: 'contradicted' }),
    await observe(1, sole, { presence: 'eligible', snapshotGeneration: 2 }),
  ];
  for (const screen of rejected) assert.equal(captureApi.appAlertProven?.(screen) ?? false, false);
});

test('P1 preserves ordinary decline for a Wait and a Check at all three timings', async () => {
  const ordinary = await observe(undefined, close);
  const marked = await observe(1, close);
  const ordinaryPresence = await observe(undefined, close, { presence: 'eligible' });
  const markedPresence = await observe(1, close, { presence: 'eligible' });
  const target = await observe(undefined, app, { presence: 'eligible' });
  for (const line of ['1. Wait for "Behind alert" to appear', '✓ "Behind alert"']) {
    const variants = [];
    for (const timing of ['ordinary', 'marked', 'before-dispatch']) {
      let considered = false;
      variants.push(
        await run(line, {
          read: (read) => {
            if (read.actionCount > 0) return target;
            if (!read.presence) return timing === 'marked' ? marked : ordinary;
            const screen =
              timing === 'marked' || (timing === 'before-dispatch' && considered)
                ? markedPresence
                : ordinaryPresence;
            considered = true;
            return screen;
          },
        }),
      );
    }
    for (const result of variants) {
      assert.deepEqual(result.actions, ['press @keep'], JSON.stringify(result.result.failure));
      assert.ok(!result.result.failure);
      assert.deepEqual(execution(result), execution(variants[0]));
    }
  }
});

test('P2 names the terminal React-only miss with the same reads and no still', async () => {
  const variants = [];
  for (const mark of [undefined, 3]) {
    const ordinary = await observe(mark, nodes, { reactTarget: 'react-behind-alert' });
    const refused = await observe(undefined, nodes, {
      reactTarget: 'react-behind-alert',
      presence: 'ineligible',
    });
    variants.push(
      await run(reactWait, { read: ({ presence }) => (presence ? refused : ordinary) }),
    );
  }
  const [base, head] = variants;
  assert.match(String(base.result.failure?.seen), /TARGET_REACT_ONLY/);
  assert.equal(base.reads.filter(({ presence }) => presence).length, 1);
  assert.equal(base.at, WAIT_BUDGET_MS);
  assert.deepEqual(base.actions, []);
  assert.deepEqual(base.shots, []);
  assert.deepEqual(execution(head), execution(base));
  assertAlert(head);
});

test('P3 names the unchanged miss after recovery and keeps its still', async () => {
  const variants = [];
  for (const mark of [undefined, 1]) {
    const ordinary = await observe(mark, sole);
    const fresh = await observe(mark, sole, { presence: 'eligible' });
    variants.push(await run(absentWait, { read: ({ presence }) => (presence ? fresh : ordinary) }));
  }
  const [base, head] = variants;
  assert.match(String(base.result.failure?.seen), /the screen did not change/);
  assert.equal(base.reads.filter(({ presence }) => presence).length, 1);
  assert.equal(base.reads.at(-1)?.presence, true);
  assert.equal(base.shots.length, 1);
  assert.deepEqual(base.actions, []);
  assert.deepEqual(execution(head), execution(base));
  assert.equal(head.result.failure?.screenshot, base.result.failure?.screenshot);
  assertAlert(head);
});

test('a proven alert stays the cause when the keyboard also covers the matching label', async () => {
  const typing: Surface = [
    ...nodes.map((node) =>
      node.ref === '@underlay' ? { ...node, rect: { ...node.rect, y: 600 } } : node,
    ),
    {
      ref: '@keyboard',
      index: 7,
      depth: 1,
      parentIndex: 0,
      type: 'Keyboard',
      rect: { x: 0, y: 500, width: 400, height: 300 },
    },
  ];
  const variants = [];
  for (const mark of [undefined, 3]) {
    const ordinary = await observe(mark, typing, { keyboardVisible: true });
    const fresh = await observe(mark, typing, { keyboardVisible: true, presence: 'eligible' });
    variants.push(
      await run('1. Wait for "Behind alert" to appear', {
        read: ({ presence }) => (presence ? fresh : ordinary),
      }),
    );
  }
  const [base, head] = variants;
  assert.equal(base.result.failure?.subreason, 'keyboard-covered');
  assert.deepEqual(head.actions, []);
  assertAlert(head);
});

test('the unstable terminal EvidenceExpired miss names the alert without a still', async () => {
  const variants = [];
  for (const mark of [undefined, 1]) {
    const ordinary = await observe(mark, sole);
    const changed = await observe(
      mark,
      sole.map((node) =>
        node.ref === '@title' ? { ...node, label: 'A different fixture heading' } : node,
      ),
    );
    const fresh = await observe(mark, sole, { presence: 'eligible' });
    variants.push(
      await run(absentWait, {
        read: ({ presence }, count) => (presence ? fresh : count === 1 ? ordinary : changed),
      }),
    );
  }
  const [base, head] = variants;
  assert.match(String(base.result.failure?.seen), /ITEM_DEADLINE_EXCEEDED/);
  assert.deepEqual(base.shots, []);
  assert.deepEqual(execution(head), execution(base));
  assertAlert(head);
});

test('P4 explicit alert actions keep both media policies and still calls', async () => {
  const opener: Surface = [
    ...app,
    {
      ...nodes[5],
      ref: '@open',
      index: 3,
      parentIndex: 1,
      label: 'Open alert',
      identifier: 'open-alert',
    },
  ];
  const first = await observe(undefined, opener, { presence: 'eligible' });
  const last = await observe(undefined, app, { presence: 'eligible' });
  for (const policy of ['strict', 'non-strict'] as const) {
    const variants = [];
    for (const mark of [undefined, 1]) {
      const theirAlert = await observe(mark, sole, { presence: 'eligible' });
      variants.push(
        await run('1. Tap "Open alert"\n2. Tap "Keep editing"\n3. Wait for "covered-id"', {
          policy,
          read: ({ actionCount }) =>
            actionCount === 0 ? first : actionCount === 1 ? theirAlert : last,
        }),
      );
    }
    const [base, head] = variants;
    assert.ok(!base.result.failure, JSON.stringify(base.result.failure));
    assert.deepEqual(base.actions, ['press @open', 'press @keep']);
    assert.ok(base.shots.length >= 2);
    assert.equal('videoPublication' in base.result && base.result.videoPublication, 'eligible');
    assert.equal(
      'nonStrictPublication' in base.result && base.result.nonStrictPublication,
      'eligible',
    );
    assert.deepEqual(execution(head), execution(base));
  }
});

test('P5 passes inside budget on the fresh target after the alert clears', async () => {
  const fresh = await observe(undefined, app);
  const variants = [];
  for (const mark of [undefined, 1]) {
    const alert = await observe(mark, sole);
    variants.push(
      await run('1. Wait for "covered-id" to appear', {
        read: (_, count) => (count === 1 ? alert : fresh),
      }),
    );
  }
  const [base, head] = variants;
  assert.ok(!base.result.failure);
  assert.equal(base.reads.length, 2);
  assert.ok(base.at < WAIT_BUDGET_MS);
  assert.deepEqual(base.actions, []);
  assert.deepEqual(execution(head), execution(base));
});

test('P6 a late newer capture keeps the original diagnosis and capture count', async () => {
  const variants = [];
  for (const mark of [undefined, 3]) {
    const alert = await observe(mark, nodes, { reactTarget: 'react-behind-alert' });
    variants.push(
      await run(reactWait, {
        read: () => alert,
        lateAfter: 2,
        firstSleepMs: WAIT_BUDGET_MS - 1000,
      }),
    );
  }
  const [base, head] = variants;
  assert.match(String(base.result.failure?.seen), /cause=acquisition-deadline/);
  assert.deepEqual(
    base.reads.map(({ at }) => at),
    [0, WAIT_BUDGET_MS - 1000, WAIT_BUDGET_MS - 500],
  );
  assert.equal(base.at, WAIT_BUDGET_MS);
  assert.deepEqual(base.shots, []);
  assert.deepEqual(head, base);
});

test('P6b an overslept poll expires its last admitted alert', async () => {
  const variants = [];
  for (const mark of [undefined, 3]) {
    const alert = await observe(mark, nodes, { reactTarget: 'react-behind-alert' });
    variants.push(await run(reactWait, { read: () => alert, firstSleepMs: WAIT_BUDGET_MS }));
  }
  const [base, head] = variants;
  assert.match(String(base.result.failure?.seen), /cause=wait-deadline/);
  assert.equal(base.reads.length, 1);
  assert.equal(base.at, WAIT_BUDGET_MS);
  assert.deepEqual(base.shots, []);
  assert.deepEqual(head, base);
});

test('P7 ordinary misses, a marked presence read and later ordinary misses keep the base outcome', async () => {
  const variants = [];
  const ordinary = await observe(undefined, app, { reactTarget: 'react-behind-alert' });
  const recovery = await observe(undefined, app, {
    reactTarget: 'react-behind-alert',
    presence: 'eligible',
  });
  for (const mark of [undefined, 1]) {
    const alert = await observe(mark, sole, {
      reactTarget: 'react-behind-alert',
      presence: 'eligible',
    });
    variants.push(
      await run(reactWait, {
        read: ({ at, presence }) => (!presence ? ordinary : at < WAIT_BUDGET_MS ? alert : recovery),
      }),
    );
  }
  const [base, head] = variants;
  assert.match(String(base.result.failure?.seen), /TARGET_REACT_ONLY/);
  assert.equal(base.reads.filter(({ presence, at }) => presence && at < WAIT_BUDGET_MS).length, 1);
  assert.deepEqual(base.reads.at(-1), { at: WAIT_BUDGET_MS, presence: true, actionCount: 0 });
  assert.deepEqual(head, base);
});

test('P8 an exact lower-window match and visible alert text both keep their original pass', async () => {
  for (const target of ['covered-id', 'Keep editing']) {
    const variants = [];
    for (const mark of [undefined, 3]) {
      const alert = await observe(mark);
      variants.push(await run(`1. Wait for "${target}" to appear`, { read: () => alert }));
    }
    const [base, head] = variants;
    assert.ok(!base.result.failure);
    assert.deepEqual(base.actions, []);
    assert.equal(base.reads.length, 1);
    assert.deepEqual(head, base);
  }
});

// Android's alerts reuse button2, so the saved id alone would pass on any other alert.
for (const [quote, passes] of [
  ['button2', true],
  ['Keep editing', false],
] as const)
  test(`a saved Wait for "${quote}" ${passes ? 'passes' : 'fails'} on another alert's button with the same id`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qaren-app-alert-wait-'));
    const store: BlockStore = { appRoot: dir, platform: 'android', appId };
    const plan = `### Alert copy\n1. Wait for "${quote}" to appear`;
    mkdirSync(join(dir, '.qaren'));
    const alert = await observe(3);
    const recorded = await run(plan, { read: () => alert, store });
    assert.ok(!recorded.result.failure);
    const saved = readBlock(loadBlock(dir, 'alert-copy')!);
    assert.ok(!('invalid' in saved));
    assert.deepEqual(saved.steps[0].selector, { id: 'button2' });
    const replacement = await observe(
      3,
      nodes.map((node) => (node.ref === '@keep' ? { ...node, label: 'Proceed' } : node)),
    );
    const replayed = await run(plan, { read: () => replacement, store });
    assert.equal(!replayed.result.failure, passes);
    assert.deepEqual(replayed.actions, []);
  });

test('a saved Wait in words replays behind an alert after its testID changed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qaren-app-alert-wait-'));
  const store: BlockStore = { appRoot: dir, platform: 'android', appId };
  const plan = '### Replay fallback\n1. Wait for "Behind alert" to appear';
  try {
    mkdirSync(join(dir, '.qaren'));
    const ordinary = await observe(undefined, app);
    const recorded = await run(plan, { read: () => ordinary, store });
    assert.ok(!recorded.result.failure);
    const saved = readBlock(loadBlock(dir, 'replay-fallback')!);
    assert.ok(!('invalid' in saved));
    assert.deepEqual(saved.steps[0].selector, { id: 'covered-id' });
    const replaced = nodes.map((node) =>
      node.ref === '@underlay' ? { ...node, identifier: 'updated-id' } : node,
    );
    const marked = await observe(3, replaced);
    const replayed = await run(plan, { read: () => marked, store });
    assert.ok(!replayed.result.failure);
    assert.ok('blocks' in replayed.result);
    assert.equal(replayed.result.blocks[0].source, 'replayed');
    assert.deepEqual(replayed.actions, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a stale mark on a refused presence recheck never names the cause', async () => {
  const before = await observe(undefined, app, { reactTarget: 'react-behind-alert' });
  const rechecked = await observe(3, nodes, {
    reactTarget: 'react-behind-alert',
    presence: 'contradicted',
  });
  const result = await run(reactWait, { read: ({ presence }) => (presence ? rechecked : before) });
  assert.equal(result.reads.filter(({ presence }) => presence).length, 1);
  assert.match(String(result.result.failure?.seen), /TARGET_REACT_ONLY/);
  assert.notEqual(result.result.failure?.subreason, 'app-alert-in-front');
});

test('saved login uses the existing miss wording', async () => {
  const ordinary = await observe(1, sole);
  const fresh = await observe(1, sole, { presence: 'eligible' });
  const result = await run(absentWait, {
    login: true,
    read: ({ presence }) => (presence ? fresh : ordinary),
  });
  assert.match(String(result.result.failure?.seen), /the screen did not change/);
  assert.notEqual(result.result.failure?.subreason, 'app-alert-in-front');
});
