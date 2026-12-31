// AI-78: on iOS an accessible Pressable around a TextInput (the Test App's Input Libraries row 2, a form
// library's Controller field) hides the input from the native capture. A presence Wait on the input's own
// testID counts the one native `<id>-pressable` wrapper whose React view holds exactly that input, and stores
// the wrapper's id so a saved block replays against the native capture.
import '../../helpers/private-tmp.ts';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join as joinPath } from 'node:path';
import { test } from 'node:test';
import { parsePlan } from '../../../dist/qa/plan.js';
import { join } from '../../../dist/qa/screen.js';
import type {
  DigestEntry,
  NativeNode,
  ReactHostObservation,
  Screen,
} from '../../../dist/qa/screen.js';
import { fieldPresence } from '../../../dist/qa/field-presence.js';
import { fieldView, wrapperPresence } from '../../../dist/qa/resolve.js';
import { WRAPPER_PRESENT_REASON, runPlan, type BlockStore } from '../../../dist/qa/walker.js';
import { guardFieldText } from './field-fixtures.ts';
import { scriptedJudge, walker } from './judgment-fixtures.ts';

const ID = 'custom-pressable';
const WRAP = `${ID}-pressable`;
const quoted = { quoted: ID, phrase: ID };

const INPUT: ReactHostObservation = {
  testID: ID,
  role: null,
  roleSource: 'none',
  capabilities: { fill: true },
};
const OTHER_INPUT: ReactHostObservation = { ...INPUT, testID: 'custom-other' };

interface Shape {
  // The wrapper's React entry lists these input hosts (default: the field's own host only).
  entryInputs?: number[];
  // Extra React hosts after the wrapper (0) and the field (1).
  hosts?: ReactHostObservation[];
  // A second native element carrying the wrapper id.
  secondWrapper?: boolean;
  // The field is also a native text input (the ordinary visible-id path).
  nativeInput?: boolean;
  reactComplete?: boolean;
  // An installed release build: native reads only.
  installed?: boolean;
  // The wrapper's frame lies below the window.
  wrapperY?: number;
  // The wrapper's frame height, such as a multiline field's at the largest text size (default 50).
  wrapperHeight?: number;
  // The app's own native iOS alert is up, away from the wrapper's centre.
  appAlert?: boolean;
}

// An ordinary capture: no typography, as a real one without platform presence reports it.
function capture(shape: Shape = {}): Screen {
  const nodes: NativeNode[] = [
    { ref: '@app', type: 'Application', rect: { x: 0, y: 0, width: 400, height: 800 } },
    { ref: '@win', type: 'Window', parentIndex: 0, rect: { x: 0, y: 0, width: 400, height: 800 } },
    {
      ref: '@wrap',
      type: 'Other',
      identifier: WRAP,
      label: 'Street',
      parentIndex: 1,
      hittable: true,
      rect: { x: 20, y: shape.wrapperY ?? 200, width: 360, height: shape.wrapperHeight ?? 50 },
    },
  ];
  if (shape.secondWrapper)
    nodes.push({ ...nodes[2], ref: '@wrap2', rect: { x: 20, y: 400, width: 360, height: 50 } });
  if (shape.appAlert)
    nodes.push({
      ref: '@alert',
      type: 'Element(7)',
      label: 'Discard changes?',
      parentIndex: 1,
      rect: { x: 40, y: 500, width: 320, height: 200 },
    });
  if (shape.nativeInput)
    nodes.push({
      ref: '@field',
      type: 'TextField',
      identifier: ID,
      parentIndex: 2,
      hittable: true,
      rect: { x: 28, y: (shape.wrapperY ?? 200) + 8, width: 340, height: 34 },
    });
  if (shape.installed) return join(nodes, [], 'app', { native: 'complete', react: 'unknown' });
  const digest = [
    {
      role: 'button',
      testID: WRAP,
      capabilities: { press: true, fill: false },
      hostIndex: 0,
      inputHostIndices: shape.entryInputs ?? [1],
    },
    {
      role: 'textinput',
      testID: ID,
      placeholder: ID,
      hostIndex: 1,
      inputHostIndices: [1],
      capabilities: { fill: true, press: false },
    },
  ] as unknown as DigestEntry[];
  return join(
    nodes,
    digest,
    'app',
    { native: 'complete', react: 'complete' },
    {
      complete: shape.reactComplete ?? true,
      hosts: [
        { testID: WRAP, role: 'button', roleSource: 'role', capabilities: { press: true } },
        { ...INPUT },
        ...(shape.hosts ?? []),
      ],
    },
  );
}

const PLAN = `## QA\n\n### Wrapped field\n\n1. Wait for "${ID}"\n`;

async function waitRun(
  screen: Screen,
  plan = PLAN,
  platform: 'ios' | 'android' = 'ios',
  store?: BlockStore,
) {
  const judge = scriptedJudge(() => assert.fail('a quoted Wait must not call Jev'));
  const f = walker([screen], judge);
  f.deps.platform = platform;
  const result = await runPlan(parsePlan(plan).blocks!, f.deps, [], store);
  // The walk's own steps keep the stored selector and reason; the streamed rows are value-free.
  return { result, rows: result.steps, actions: f.actions };
}

test('the field inside its one pressable wrapper is present by its own testID', async () => {
  const screen = capture();
  assert.equal(wrapperPresence(quoted, screen)?.ref, '@wrap');
  const { result, rows, actions } = await waitRun(screen);
  assert.equal(result.verdict, 'PASS', JSON.stringify(result.failure));
  const row = rows.find((r) => r.kind === 'step' && r.outcome === 'pass');
  assert.deepEqual(row?.selector, { id: WRAP });
  assert.equal(row?.reason, WRAPPER_PRESENT_REASON);
  assert.deepEqual(actions, []);
});

for (const [name, shape] of [
  ['the capture that saved it', {}],
  ['a capture where React saw only part of the screen', { reactComplete: false }],
  ['an installed app, which has no React evidence', { installed: true }],
] as Array<[string, Shape]>)
  test(`a saved Wait on the wrapped field replays by the wrapper on ${name}`, async () => {
    const appRoot = mkdtempSync(joinPath(tmpdir(), 'ios-wrapper-'));
    mkdirSync(joinPath(appRoot, '.qaren'));
    const store = { appRoot, platform: 'ios', appId: 'com.example.app' } as const;
    const seed = await waitRun(capture(), PLAN, 'ios', store);
    assert.deepEqual(seed.result.blocksWritten, ['wrapped-field']);
    const { result, rows } = await waitRun(capture(shape), PLAN, 'ios', store);
    assert.equal(result.verdict, 'PASS', JSON.stringify(result.failure));
    assert.equal(result.path, 'replay');
    assert.deepEqual(rows[0].selector, { id: WRAP });
  });

test('the field in its wrapper counts in the "to appear" presence form too', async () => {
  const { result } = await waitRun(capture(), PLAN.replace(`"${ID}"`, `"${ID}" to appear`));
  assert.equal(result.verdict, 'PASS', JSON.stringify(result.failure));
});

test('a native field keeps its own id and never the wrapper', async () => {
  const screen = capture({ nativeInput: true });
  assert.equal(wrapperPresence(quoted, screen), undefined);
  const { result, rows } = await waitRun(screen);
  assert.equal(result.verdict, 'PASS', JSON.stringify(result.failure));
  const row = rows.find((r) => r.kind === 'step' && r.outcome === 'pass');
  assert.deepEqual(row?.selector, { id: ID });
  assert.notEqual(row?.reason, WRAPPER_PRESENT_REASON);
});

for (const [name, shape] of [
  ['the wrapper holds a second input', { entryInputs: [1, 2], hosts: [OTHER_INPUT] }],
  ['the wrapper entry names another input', { entryInputs: [2], hosts: [OTHER_INPUT] }],
  ['two wrappers carry the wrapper id', { secondWrapper: true }],
  ['React saw only part of the screen', { reactComplete: false }],
  ['the wrapper lies below the window', { wrapperY: 900 }],
] as Array<[string, Shape]>) {
  test(`no wrapper stands in when ${name}`, () => {
    assert.equal(wrapperPresence(quoted, capture(shape)), undefined);
  });
}

test('a Wait whose wrapper holds a second input keeps failing as before', async () => {
  const { result, rows } = await waitRun(capture({ entryInputs: [1, 2], hosts: [OTHER_INPUT] }));
  assert.equal(result.verdict, 'FAIL');
  assert.match(result.failure?.seen ?? '', /^TARGET_REACT_ONLY: "custom-pressable"/);
  assert.ok(!rows.some((r) => r.reason === WRAPPER_PRESENT_REASON));
});

test('an Android Wait never resolves through the wrapper', async () => {
  const { result, rows } = await waitRun(capture(), PLAN, 'android');
  assert.equal(result.verdict, 'FAIL');
  assert.ok(!rows.some((r) => r.reason === WRAPPER_PRESENT_REASON));
});

test('a stored id or an exact text never resolves through the wrapper', () => {
  const screen = capture();
  assert.equal(wrapperPresence({ ...quoted, exact: 'id' }, screen), undefined);
  assert.equal(wrapperPresence({ ...quoted, exact: 'text' }, screen), undefined);
});

test('the wrapper itself is present by its own id on the ordinary path', async () => {
  assert.equal(wrapperPresence({ quoted: WRAP, phrase: WRAP }, capture()), undefined);
  const { result, rows } = await waitRun(capture(), PLAN.replace(`"${ID}"`, `"${WRAP}"`));
  assert.equal(result.verdict, 'PASS', JSON.stringify(result.failure));
  const row = rows.find((r) => r.kind === 'step' && r.outcome === 'pass');
  assert.deepEqual(row?.selector, { id: WRAP });
  assert.notEqual(row?.reason, WRAPPER_PRESENT_REASON);
});

// QA at the pull request head on a complex app: a Wait on a form field's own testID passed through its
// one native wrapper while `Expect field` on the same testID reported the react-only gap. The field
// assertion counts the same wrapper evidence, on the same terms, and still reads no text member.
const FIELD = `## QA\n\n### Wrapped field\n\n1. Expect field "${ID}" on screen\n`;

test('Expect field counts the field inside its one pressable wrapper as Wait does, without reading text', () => {
  const screen = guardFieldText(capture(), (key) => {
    throw new Error(`value-bearing ${key} read by the field projection`);
  });
  assert.deepEqual(fieldPresence(fieldView(screen, ID, 'ios')), {
    verdict: 'present',
    via: 'wrapper',
  });
  assert.deepEqual(fieldPresence(fieldView(screen, ID, 'android')), {
    verdict: 'unsure',
    gap: 'react-only',
  });
});

test('an iOS Expect field line passes on the wrapper with the fixed wrapper reason and no selector', async () => {
  const { result, rows, actions } = await waitRun(capture(), FIELD);
  assert.equal(result.verdict, 'PASS', JSON.stringify(result.failure));
  const row = rows.find((r) => r.kind === 'step' && r.outcome === 'pass');
  assert.equal(row?.reason, WRAPPER_PRESENT_REASON);
  assert.equal(row?.selector, undefined);
  assert.deepEqual(actions, []);
});

test('an Android Expect field line never resolves through the wrapper', async () => {
  const { result } = await waitRun(capture(), FIELD, 'android');
  assert.equal(result.verdict, 'FAIL');
  assert.match(result.failure?.seen ?? '', /^FIELD_PRESENCE_UNSURE: react-only;/);
});

for (const [name, shape] of [
  ['the wrapper holds a second input', { entryInputs: [1, 2], hosts: [OTHER_INPUT] }],
  ['two wrappers carry the wrapper id', { secondWrapper: true }],
  ['React saw only part of the screen', { reactComplete: false }],
] as Array<[string, Shape]>) {
  test(`Expect field keeps the react-only gap when ${name}`, () => {
    assert.deepEqual(fieldPresence(fieldView(capture(shape), ID, 'ios')), {
      verdict: 'unsure',
      gap: 'react-only',
    });
  });
}

// A wrapper that stands for the field but is hidden names the gap the docs give for a hidden control, as a
// native carrier would, instead of react-only; neither passes, as a Wait does not pass either.
for (const [name, shape, gap] of [
  ['the wrapper lies below the window', { wrapperY: 900 }, 'offscreen'],
  ["the app's own iOS alert is up", { appAlert: true }, 'covered'],
] as Array<[string, Shape, string]>) {
  test(`Expect field reports ${gap} when ${name}, and Wait does not pass either`, async () => {
    const screen = capture(shape);
    assert.equal(wrapperPresence(quoted, screen), undefined);
    assert.deepEqual(fieldPresence(fieldView(screen, ID, 'ios')), { verdict: 'unsure', gap });
  });
}

// A wrapper taller than the window (a multiline field at the largest text size) has its centre below the
// screen. A Wait counts it present once its shown part fills at least half the window; Expect field must
// count it on the same terms, and report offscreen when only a sliver shows, as the Wait then fails too.
test('Expect field counts a wrapper taller than the window exactly when a Wait does', async () => {
  const tall = capture({ wrapperY: 200, wrapperHeight: 1400 });
  assert.equal(tall.elements.find((e) => e.testID === WRAP)?.offscreen, true);
  assert.equal(wrapperPresence(quoted, tall)?.ref, '@wrap');
  assert.deepEqual(fieldPresence(fieldView(tall, ID, 'ios')), {
    verdict: 'present',
    via: 'wrapper',
  });
  const { result } = await waitRun(tall, FIELD);
  assert.equal(result.verdict, 'PASS', JSON.stringify(result.failure));

  const sliver = capture({ wrapperY: 700, wrapperHeight: 1400 });
  assert.equal(wrapperPresence(quoted, sliver), undefined);
  assert.deepEqual(fieldPresence(fieldView(sliver, ID, 'ios')), {
    verdict: 'unsure',
    gap: 'offscreen',
  });
});
