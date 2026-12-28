import '../../helpers/private-tmp.ts';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { serializeBlock } from '../../../dist/qa/blocks.js';
import { captureScreen } from '../../../dist/qa/capture.js';
import { RunInputs, withInputs } from '../../../dist/qa/inputs.js';
import type { Ledger, LedgerRow } from '../../../dist/qa/ledger.js';
import { parsePlan, type Block } from '../../../dist/qa/plan.js';
import { ObservedPrivacy } from '../../../dist/qa/privacy.js';
import { join as joinScreen, type NativeNode, type Screen } from '../../../dist/qa/screen.js';
import { runPlan, walkBlock, type BlockStore, type WalkerDeps } from '../../../dist/qa/walker.js';

const MISS = 'press-selector-miss ';
const REPORT = 'press-selector-report ';
const MISS_KEYS = [
  'line',
  'operationId',
  'observation',
  'pass',
  'front',
  'presence',
  'held',
  'nativeCoverage',
  'reactCoverage',
  'selector',
  'sameAuthoredQuote',
  'rawNativeIds',
  'joinedNativeIds',
  'reactOnlyIds',
  'identities',
  'actionView',
  'disabled',
  'semanticDisabled',
  'hittable',
  'offscreen',
  'authoredControl',
];
const REPORT_KEYS = ['line', 'operationId', 'pass', 'decision', 'summary'];

const ID = 'qa-open-fill-delivery';
const HOME = `### Home\n1. Tap "${ID}"\n`;
const WINDOW = {
  type: 'Window',
  index: 0,
  ref: '@w',
  rect: { x: 0, y: 0, width: 400, height: 800 },
} as NativeNode;

function button(identifier: string, label = identifier, ref = '@n1', index = 1): NativeNode {
  return {
    type: 'Button',
    index,
    parentIndex: 0,
    rect: { x: 10, y: 100 * index, width: 240, height: 50 },
    ref,
    enabled: true,
    hittable: true,
    label,
    identifier,
  } as NativeNode;
}

const reactButton = (label: string, disabled: boolean) => ({
  role: 'button',
  label,
  disabled,
  capabilities: { press: true, fill: false },
});

interface Shape {
  nodes: NativeNode[];
  digest?: unknown[];
}
interface Clock {
  time: number;
  sends: number;
  rows: LedgerRow[];
}

type Read = [observation: number | null, presence: boolean, time: number];

// A fake Android adapter: each acquisition costs 100 ms, sleep alone advances the poll cadence and
// every send is authorized through the press context before it counts.
function harness(shape: (clock: Clock) => Shape, extra: Partial<WalkerDeps> = {}) {
  const clock: Clock = { time: 0, sends: 0, rows: [] };
  const reads: Read[] = [];
  const notes: string[] = [];
  const shots: string[] = [];
  const deps: WalkerDeps = {
    platform: 'android',
    judge: {
      calls: [],
      ask() {
        throw new Error('a quoted Tap never asks the model');
      },
    },
    now: () => clock.time,
    sleep: async (ms) => {
      clock.time += ms;
    },
    captureScreen: async (options) => {
      clock.time += 100;
      reads.push([options?.observation ?? null, !!options?.platformPresence, clock.time]);
      const { nodes, digest } = shape(clock);
      return joinScreen([WINDOW, ...nodes], (digest ?? []) as never, 'app', {
        native: 'complete',
        react: 'complete',
      });
    },
    press: async (_ref, context) => {
      context.authorize();
      clock.sends += 1;
      return { ok: true, proven: true };
    },
    screenshot: async (name) => {
      shots.push(name);
      return undefined;
    },
    row: (row) => clock.rows.push(row),
    note: (line) => notes.push(line),
    ...extra,
  } as WalkerDeps;
  return { deps, clock, reads, notes, shots };
}

const misses = (notes: string[]) =>
  notes.filter((n) => n.startsWith(MISS)).map((n) => JSON.parse(n.slice(MISS.length)));
const reports = (notes: string[]) =>
  notes.filter((n) => n.startsWith(REPORT)).map((n) => JSON.parse(n.slice(REPORT.length)));
const ours = (notes: string[]) => notes.filter((n) => n.startsWith('press-selector'));

function blocks(markdown: string): Block[] {
  const parsed = parsePlan(markdown);
  assert.ok(parsed.blocks, JSON.stringify(parsed.refused));
  return parsed.blocks;
}

// A private app root holding one canonical saved Android block with the given stored IDs.
function seeded(plan: string, ids: Record<number, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'qaren-replay-press-'));
  const store: BlockStore = { platform: 'android', appId: 'dev.synthetic', appRoot: dir };
  const [block] = blocks(plan);
  const rows = block.items.map((item) => ({
    block: block.slug,
    line: item.line,
    text: item.raw,
    kind: 'step',
    attempt: 1,
    t: 0,
    outcome: 'pass',
    resolvedBy: 'exact',
    selector: { id: ids[item.line] },
  })) as LedgerRow[];
  const serialized = serializeBlock(block, rows, store);
  assert.ok('yaml' in serialized && serialized.yaml, JSON.stringify(serialized));
  mkdirSync(join(dir, '.qaren', 'actions'), { recursive: true });
  const file = join(dir, '.qaren', 'actions', `${block.slug}.yaml`);
  writeFileSync(file, serialized.yaml);
  return {
    store,
    file,
    bytes: serialized.yaml,
    done: () => rmSync(dir, { recursive: true, force: true }),
  };
}

async function run(
  plan: string,
  shape: (clock: Clock) => Shape,
  options: { ids?: Record<number, string>; extra?: Partial<WalkerDeps> } = {},
) {
  const saved = options.ids ? seeded(plan, options.ids) : undefined;
  try {
    const h = harness(shape, options.extra);
    const result = (await runPlan(blocks(plan), h.deps, [], saved?.store)) as Ledger;
    const yaml = saved ? readFileSync(saved.file, 'utf8') : undefined;
    return { ...h, result, yaml, seed: saved?.bytes };
  } finally {
    saved?.done();
  }
}

// Experiment C: the native button stays; a label-matched React twin is disabled until 300 ms.
const experimentC = (clock: Clock): Shape => ({
  nodes: [button(clock.sends ? 'successor' : ID)],
  digest: [reactButton(ID, clock.time < 300)],
});
const recovery: Partial<WalkerDeps> = { presenceUnavailable: true, hideDevMenu: async () => {} };

test('a saved miss and its re-walk keep their own decision and summary reads after a later recovery read', async () => {
  const replay = await run(HOME, experimentC, { ids: { 2: ID }, extra: recovery });
  assert.equal(replay.result.verdict, 'FAIL');
  assert.equal(replay.result.path, 'replay→walk@2');
  assert.deepEqual(
    replay.clock.rows.map((row) => row.outcome),
    ['retry', 'fail'],
  );
  assert.deepEqual(new Set(replay.clock.rows.map((row) => row.operationId)), new Set([1]));
  assert.equal(replay.clock.sends, 0);
  assert.equal(replay.yaml, replay.seed);
  assert.deepEqual(replay.reads, [
    [1, false, 100],
    [2, false, 200],
    [3, true, 300],
  ]);
  const [stored, repair] = misses(replay.notes);
  assert.equal(misses(replay.notes).length, 2);
  assert.deepEqual(Object.keys(stored), MISS_KEYS);
  // Facts from the read that decided, not from the healthy recovery read 3.
  assert.deepEqual(stored, {
    line: 2,
    operationId: 1,
    observation: 1,
    pass: 'stored',
    front: 'app',
    presence: false,
    held: false,
    nativeCoverage: 'complete',
    reactCoverage: 'complete',
    selector: 'id',
    sameAuthoredQuote: true,
    rawNativeIds: 'unknown',
    joinedNativeIds: 1,
    reactOnlyIds: 0,
    identities: 1,
    actionView: false,
    disabled: true,
    semanticDisabled: false,
    hittable: true,
    offscreen: false,
    authoredControl: 'unavailable',
  });
  assert.deepEqual(
    { ...repair },
    {
      ...stored,
      observation: 2,
      pass: 'repair',
      selector: 'authored',
      sameAuthoredQuote: 'unknown',
      authoredControl: 'unassessed',
    },
  );
  assert.deepEqual(reports(replay.notes), [
    { line: 2, operationId: 1, pass: 'stored', decision: 1, summary: 1 },
    { line: 2, operationId: 1, pass: 'repair', decision: 2, summary: 3 },
  ]);
  assert.deepEqual(Object.keys(reports(replay.notes)[0]), REPORT_KEYS);

  const fresh = await run(HOME, experimentC, { extra: recovery });
  assert.equal(fresh.result.verdict, 'FAIL');
  assert.equal(fresh.clock.sends, 0);
  assert.deepEqual(
    misses(fresh.notes).map(({ pass, observation, identities, disabled }) => ({
      pass,
      observation,
      identities,
      disabled,
    })),
    [{ pass: 'walk', observation: 1, identities: 1, disabled: true }],
  );
  assert.deepEqual(reports(fresh.notes), [
    { line: 2, operationId: 1, pass: 'walk', decision: 1, summary: 2 },
  ]);
});

test('an always-enabled twin sends once and leaves no miss note', async () => {
  const replay = await run(
    HOME,
    (clock) => ({
      nodes: [button(clock.sends ? 'successor' : ID)],
      digest: [reactButton(ID, false)],
    }),
    { ids: { 2: ID }, extra: recovery },
  );
  assert.equal(replay.result.verdict, 'PASS');
  assert.equal(replay.clock.sends, 1);
  assert.deepEqual(ours(replay.notes), []);
});

test('the first miss is kept when the launch poll later reuses a different read', async () => {
  const fresh = await run(HOME, (clock) =>
    clock.time < 200
      ? { nodes: [] }
      : { nodes: [button(clock.sends ? 'successor' : ID)], digest: [reactButton(ID, true)] },
  );
  assert.equal(fresh.result.verdict, 'FAIL');
  assert.equal(fresh.result.path, 'walk');
  assert.equal(fresh.clock.sends, 0);
  assert.deepEqual(fresh.reads, [
    [1, false, 100],
    [2, false, 200],
  ]);
  const notes = misses(fresh.notes);
  assert.equal(notes.length, 1);
  assert.deepEqual(
    {
      observation: notes[0].observation,
      identities: notes[0].identities,
      joinedNativeIds: notes[0].joinedNativeIds,
      singleton: [
        notes[0].actionView,
        notes[0].disabled,
        notes[0].semanticDisabled,
        notes[0].hittable,
        notes[0].offscreen,
      ],
    },
    {
      observation: 1,
      identities: 0,
      joinedNativeIds: 0,
      singleton: ['unknown', 'unknown', 'unknown', 'unknown', 'unknown'],
    },
  );
  assert.deepEqual(reports(fresh.notes), [
    { line: 2, operationId: 1, pass: 'walk', decision: 1, summary: 2 },
  ]);
});

test('a fresh Tap that passes after a late arrival keeps its one miss and sends no report', async () => {
  const fresh = await run(HOME, (clock) => ({
    nodes: clock.time >= 1500 ? [button(clock.sends ? 'successor' : ID)] : [],
  }));
  assert.equal(fresh.result.verdict, 'PASS');
  assert.equal(fresh.clock.sends, 1);
  assert.deepEqual(
    misses(fresh.notes).map(({ pass, observation, identities }) => ({
      pass,
      observation,
      identities,
    })),
    [{ pass: 'walk', observation: 1, identities: 0 }],
  );
  assert.deepEqual(reports(fresh.notes), []);
});

test('held compares the held read with the decision read', async () => {
  const { pressSelectorMiss } = await import('../../../dist/qa/replay-press-diagnostic.js');
  const screen = joinScreen([WINDOW, button(ID)], [], 'app', {
    native: 'complete',
    react: 'complete',
  });
  const base = {
    line: 2,
    operationId: 1,
    pass: 'walk' as const,
    target: { quoted: ID, phrase: ID },
    refusal: { refuse: 'TARGET_NOT_FOUND', reason: 'synthetic' },
  };
  const held = (heldId: number | undefined, id: number) =>
    pressSelectorMiss({
      ...base,
      held: heldId,
      read: { id, screen, platformPresence: false },
    }).held;
  assert.equal(held(7, 7), true);
  assert.equal(held(7, 8), false);
  assert.equal(held(undefined, 7), false);
});

// One attested read through the real capture path, with the capture's reporter attached.
function attestedRead(nodes: object[], digest: unknown[]): Promise<Screen> {
  const native = nodes.map((node, index) => ({
    index,
    depth: 0,
    type: 'android.widget.Button',
    packageName: 'dev.synthetic',
    enabled: true,
    hittable: true,
    visibleToUser: true,
    rect: { x: 0, y: index * 60, width: 100, height: 50 },
    ...node,
  }));
  return captureScreen({
    appId: 'dev.synthetic',
    requirePrivateInputs: true,
    now: () => 0,
    warn: () => {},
    native: async () => ({
      nodes: native,
      truncated: false,
      normalizationDroppedNodes: 0,
      snapshotVerdict: { state: 'ok', nodeCount: native.length, refMapUpdated: true, reasons: [] },
      keyboardVisible: false,
    }),
    react: async () => ({
      interactive: digest,
      verdict: { state: 'ok', path: 'interactive', complete: true },
      hostEvidence: { hosts: [], complete: true },
    }),
  } as never);
}

test('the raw native ID count comes from the attested capture and counts identifiers only', async () => {
  const { nativeIdentifierCount } = await import('../../../dist/qa/capture.js');
  const nodes = [
    { ref: '@a', identifier: 'qa-key-done', label: 'Done' },
    { ref: '@b', identifier: 'qa-other', label: 'qa-key-done', type: 'android.widget.TextView' },
  ];
  const screen = await attestedRead(nodes, [reactButton('Done', true)]);
  assert.equal(nativeIdentifierCount(screen, 'qa-key-done'), 1);
  assert.equal(nativeIdentifierCount(screen, 'Done'), 0);
  const joined = joinScreen([WINDOW, button('qa-key-done', 'Done')], [], 'app', {
    native: 'complete',
    react: 'complete',
  });
  assert.equal(nativeIdentifierCount(joined, 'qa-key-done'), undefined);

  const plan = '### Keys\n1. Tap "Done"\n';
  const saved = seeded(plan, { 2: 'qa-key-done' });
  try {
    const h = harness(() => ({ nodes: [] }));
    h.deps.captureScreen = () => attestedRead(nodes, [reactButton('Done', true)]);
    const result = (await runPlan(blocks(plan), h.deps, [], saved.store)) as Ledger;
    assert.equal(result.verdict, 'FAIL');
    const [stored] = misses(h.notes);
    assert.equal(stored.pass, 'stored');
    assert.equal(stored.rawNativeIds, 1);
    // Acquisition coverage, as the failure receipt reports it.
    assert.equal(stored.nativeCoverage, 'complete');
    assert.equal(stored.reactCoverage, 'complete');
    assert.equal(stored.joinedNativeIds, 1);
    assert.equal(stored.identities, 1);
    assert.equal(stored.actionView, false);
  } finally {
    saved.done();
  }
});

const STALE = '### Keys\n1. Tap "Open"\n2. Tap "Done"\n';
const OLD_DONE = 'qa-key-done';
// After Open, Done carries a new native ID; a separate text carries the old ID only as its label.
function staleDone(gone?: (clock: Clock) => boolean) {
  return (clock: Clock): Shape => {
    if (clock.sends === 0) return { nodes: [button('qa-open', 'Open', '@open')] };
    if (clock.sends >= 2) return { nodes: [button('qa-pressed', 'Pressed', '@pressed')] };
    const decoy = {
      ...button('qa-decoy', OLD_DONE, '@decoy', 2),
      type: 'TextView',
      hittable: false,
    } as NativeNode;
    return {
      nodes: gone?.(clock) ? [decoy] : [button('qa-key-done-alternate', 'Done', '@done'), decoy],
    };
  };
}

test('a stale Done beside an old-ID label decoy repairs to the new ID with one send', async () => {
  const replay = await run(STALE, staleDone(), {
    ids: { 2: 'qa-open', 3: OLD_DONE },
  });
  assert.equal(replay.result.verdict, 'PASS', JSON.stringify(replay.result.failure));
  assert.equal(replay.result.path, 'replay→walk@3');
  assert.equal(replay.clock.sends, 2);
  const lineRows = replay.clock.rows.filter((row) => row.line === 3);
  assert.deepEqual(
    lineRows.map((row) => row.outcome),
    ['retry', 'pass'],
  );
  assert.equal(lineRows[0].operationId, lineRows[1].operationId);
  assert.deepEqual(
    replay.clock.rows.filter((row) => row.line === 2).map((row) => row.outcome),
    ['pass'],
  );
  const seedLines = replay.seed!.split('\n');
  const savedLines = replay.yaml!.split('\n');
  assert.deepEqual(
    savedLines.filter((line, index) => line !== seedLines[index]).map((line) => line.trim()),
    ['- tapOn: { id: "qa-key-done-alternate" }'],
  );
  const notes = misses(replay.notes);
  assert.equal(notes.length, 1);
  assert.deepEqual(
    {
      pass: notes[0].pass,
      line: notes[0].line,
      operationId: notes[0].operationId,
      rawNativeIds: notes[0].rawNativeIds,
      joinedNativeIds: notes[0].joinedNativeIds,
      identities: notes[0].identities,
      sameAuthoredQuote: notes[0].sameAuthoredQuote,
      authoredControl: notes[0].authoredControl,
    },
    {
      pass: 'stored',
      line: 3,
      operationId: lineRows[0].operationId,
      rawNativeIds: 'unknown',
      joinedNativeIds: 0,
      identities: 0,
      sameAuthoredQuote: false,
      authoredControl: 'selected',
    },
  );
  assert.deepEqual(
    reports(replay.notes).map(({ pass, decision, summary }) => ({
      pass,
      same: decision === summary,
    })),
    [{ pass: 'stored', same: true }],
  );
  for (const text of [OLD_DONE, 'qa-key-done-alternate', 'Done', 'qa-decoy', 'Open'])
    assert.ok(!ours(replay.notes).join('\n').includes(text), text);
});

test('the stored control stays selected when Done is gone before the authored repair read', async () => {
  const replay = await run(
    STALE,
    staleDone((clock) => clock.rows.some((row) => row.line === 3 && row.outcome === 'retry')),
    { ids: { 2: 'qa-open', 3: OLD_DONE } },
  );
  assert.equal(replay.result.verdict, 'FAIL');
  assert.equal(replay.clock.sends, 1);
  assert.equal(replay.yaml, replay.seed);
  const [stored, repair] = misses(replay.notes);
  assert.equal(stored.authoredControl, 'selected');
  assert.equal(repair.pass, 'repair');
  assert.equal(repair.authoredControl, 'unassessed');
  assert.ok(repair.observation > stored.observation);
});

test('duplicate native IDs stay ambiguous with zero sends and no miss note', async () => {
  const replay = await run(
    HOME,
    () => ({ nodes: [button(ID, ID, '@n1', 1), button(ID, ID, '@n2', 2)] }),
    { ids: { 2: ID } },
  );
  assert.equal(replay.result.verdict, 'FAIL');
  assert.equal(replay.result.path, 'replay');
  assert.match(replay.result.failure?.seen ?? '', /^TARGET_AMBIGUOUS:/);
  assert.equal(replay.clock.sends, 0);
  assert.deepEqual(ours(replay.notes), []);
});

test('an ordinary success adds no read and no note', async () => {
  for (const ids of [undefined, { 2: ID }]) {
    const out = await run(HOME, (clock) => ({ nodes: [button(clock.sends ? 'successor' : ID)] }), {
      ids,
    });
    assert.equal(out.result.verdict, 'PASS');
    assert.equal(out.clock.sends, 1);
    assert.deepEqual(out.reads, [
      [1, false, 100],
      [2, false, 200],
    ]);
    assert.deepEqual(ours(out.notes), []);
  }
});

test('a throwing note callback leaves rows, sends and saved bytes unchanged', async () => {
  const quiet = await run(HOME, experimentC, { ids: { 2: ID }, extra: recovery });
  const attempted: string[] = [];
  const loud = await run(HOME, experimentC, {
    ids: { 2: ID },
    extra: {
      ...recovery,
      note: (line) => {
        if (!line.startsWith('press-selector')) return;
        attempted.push(line);
        throw new Error('note sink failed');
      },
    },
  });
  assert.deepEqual(
    misses(attempted).map((note) => note.pass),
    ['stored', 'repair'],
  );
  assert.equal(loud.result.verdict, quiet.result.verdict);
  assert.equal(loud.result.path, quiet.result.path);
  assert.deepEqual(
    loud.clock.rows.map((row) => [row.line, row.outcome, row.operationId]),
    quiet.clock.rows.map((row) => [row.line, row.outcome, row.operationId]),
  );
  assert.equal(loud.clock.sends, quiet.clock.sends);
  assert.equal(loud.yaml, loud.seed);
  assert.deepEqual(loud.reads, quiet.reads);
});

test('iOS and Wait misses leave no note', async () => {
  const ios = await run(HOME, experimentC, {
    ids: { 2: ID },
    extra: { ...recovery, platform: 'ios' },
  });
  assert.equal(ios.result.verdict, 'FAIL');
  assert.deepEqual(ours(ios.notes), []);
  const wait = await run(`### Home\n1. Wait for "${ID}" to appear\n`, () => ({ nodes: [] }));
  assert.equal(wait.result.verdict, 'FAIL');
  assert.deepEqual(ours(wait.notes), []);
});

test('only a run without registered inputs emits either prefix, under both video policies', async () => {
  const synthetic = ['ZXQ9VJ8K5', ID, 'successor'];
  for (const videoPolicy of ['strict', 'non-strict'] as const) {
    for (const inputs of ['none', 'non-secret', 'strict'] as const) {
      const privacy = new ObservedPrivacy();
      const diagnostics: unknown[] = [];
      const go = () =>
        run(HOME, experimentC, {
          ids: { 2: ID },
          extra: {
            ...recovery,
            privacy,
            videoPolicy,
            diagnostic: (event) => diagnostics.push(event),
            targetMiss: (event) => diagnostics.push(event),
            pressRetry: (event) => diagnostics.push(event),
          },
        });
      const out =
        inputs === 'none'
          ? await go()
          : await withInputs(
              new RunInputs(
                { TOKEN: 'ZXQ9VJ8K5' },
                ['TOKEN'],
                privacy,
                inputs === 'non-secret' ? ['TOKEN'] : [],
              ),
              go,
            );
      const label = `${videoPolicy}/${inputs}`;
      assert.equal(out.result.verdict, 'FAIL', label);
      assert.equal(out.clock.sends, 0, label);
      assert.equal(ours(out.notes).length, inputs === 'none' ? 4 : 0, label);
      assert.ok(!JSON.stringify(diagnostics).includes('press-selector'), label);
      for (const note of misses(out.notes)) {
        assert.deepEqual(Object.keys(note), MISS_KEYS, label);
        for (const [key, value] of Object.entries(note))
          assert.ok(
            typeof value === 'number' || typeof value === 'boolean' || typeof value === 'string',
            `${label} ${key}`,
          );
      }
      for (const text of synthetic)
        assert.ok(!ours(out.notes).join('\n').includes(text), `${label} ${text}`);
    }
  }
});

test('a note adds no screenshot', async () => {
  const withNote = await run(HOME, experimentC, { ids: { 2: ID }, extra: recovery });
  const withoutNote = await run(HOME, experimentC, {
    ids: { 2: ID },
    extra: { ...recovery, note: undefined },
  });
  assert.deepEqual(withNote.shots, withoutNote.shots);
});

test('a Tap that loses its target after an authorized front-edge refusal emits no selector notes', async () => {
  let authorizations = 0;
  let frontRecoveries = 0;
  const out = await run(HOME, () => ({ nodes: frontRecoveries === 0 ? [button(ID)] : [] }), {
    extra: {
      press: async (_ref, context) => {
        context.authorize();
        authorizations += 1;
        return context.refuseFrontEdge('none');
      },
      recoverFront: async ({ marker, cut }) => {
        assert.equal(marker, true);
        assert.equal(authorizations, 1);
        assert.equal(cut(), 'restartable');
        frontRecoveries += 1;
        return { kind: 'restored', declined: true };
      },
      failureFront: async () => assert.fail('the app front was restored'),
    },
  });
  assert.equal(out.result.verdict, 'FAIL');
  assert.ok(out.result.failure?.screen);
  assert.equal(authorizations, 1);
  assert.equal(frontRecoveries, 1);
  assert.deepEqual(
    out.clock.rows.map((row) => row.outcome),
    ['retry', 'fail'],
  );
  assert.deepEqual(ours(out.notes), []);
});

for (const options of [{ login: true }, { recover: false }] as const) {
  test(`a quoted Tap miss in a ${Object.keys(options)[0]} walk emits no selector notes`, async () => {
    const [block] = blocks(HOME);
    const h = harness(experimentC);
    const outcome = await walkBlock(block, h.deps, 0, [], undefined, undefined, options);
    assert.ok(outcome.failure?.screen);
    assert.equal(h.clock.sends, 0);
    assert.deepEqual(ours(h.notes), []);
  });
}

for (const prefix of [MISS, REPORT]) {
  test(`cancellation from the ${prefix.trim()} callback still ends the run`, async () => {
    const abort = Object.assign(new Error('note sink aborted'), { name: 'AbortError' });
    const h = harness(experimentC, {
      note: (line) => {
        if (line.startsWith(prefix)) throw abort;
      },
    });
    await assert.rejects(runPlan(blocks(HOME), h.deps), (error) => error === abort);
  });
}

test('two fully clipped matches report zero identities left, not unknown', async () => {
  const frame = {
    ref: '@0',
    type: 'android.widget.FrameLayout',
    rect: { x: 0, y: 0, width: 400, height: 800 },
  };
  const viewport = {
    ref: '@1',
    type: 'android.widget.ScrollView',
    parentIndex: 0,
    depth: 1,
    rect: { x: 0, y: 100, width: 200, height: 200 },
    scrollable: true,
  };
  const clipped = (ref: string, y: number) => ({
    ref,
    parentIndex: 1,
    depth: 2,
    rect: { x: 0, y, width: 200, height: 28 },
    identifier: 'qa-key-done',
    label: 'Done',
    visibleToUser: false,
    hittable: false,
  });
  const h = harness(() => ({ nodes: [] }));
  h.deps.captureScreen = () =>
    attestedRead([frame, viewport, clipped('@2', 340), clipped('@3', 380)], []);
  const result = (await runPlan(blocks('### Keys\n1. Tap "Done"\n'), h.deps)) as Ledger;
  assert.equal(result.verdict, 'FAIL');
  assert.equal(h.clock.sends, 0);
  const [miss] = misses(h.notes);
  assert.equal(misses(h.notes).length, 1);
  assert.equal(miss.pass, 'walk');
  assert.equal(miss.identities, 0);
  assert.equal(miss.actionView, 'unknown');
});

test('a saved ID under an unquoted plan line leaves no note', async () => {
  const plan = '### Keys\n1. Tap the Done button\n';
  const out = await run(plan, () => ({ nodes: [button('qa-other', 'Other')] }), {
    ids: { 2: 'qa-key-done' },
  });
  assert.equal(out.result.verdict, 'REFUSED');
  assert.equal(out.result.path, 'replay→walk@2');
  assert.deepEqual(
    out.result.steps.map(({ line, outcome, resolvedBy, reason }) => [
      line,
      outcome,
      resolvedBy,
      reason?.split(':', 1)[0],
    ]),
    [
      [2, 'retry', 'exact', 'REPLAY_SELECTOR'],
      [2, 'fail', 'jev', 'SCREEN_EVIDENCE_INCOMPLETE'],
    ],
  );
  assert.equal(out.clock.sends, 0);
  assert.deepEqual(ours(out.notes), []);
});

test('a miss note that fails to write leaves no report', async () => {
  const attempted: string[] = [];
  const written: string[] = [];
  const out = await run(HOME, experimentC, {
    ids: { 2: ID },
    extra: {
      ...recovery,
      note: (line) => {
        if (line.startsWith(MISS)) {
          attempted.push(line);
          throw new Error('miss sink failed');
        }
        written.push(line);
      },
    },
  });
  assert.deepEqual(
    misses(attempted).map((note) => note.pass),
    ['stored', 'repair'],
  );
  assert.equal(out.result.verdict, 'FAIL');
  assert.equal(out.clock.sends, 0);
  assert.deepEqual(ours(written), []);
});
