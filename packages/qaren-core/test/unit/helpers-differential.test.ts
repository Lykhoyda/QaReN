import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import {
  buildRuntimeFragment,
  RUNTIME_MARKER,
} from '../../../../scripts/build-injected-helpers.ts';
import { HELPERS_VERSION, INJECTED_HELPERS } from '../../dist/injected-helpers.js';
import { DECLARED_EDITS, SCAN_ALIASES, SCAN_DECLARATIONS } from '../fixtures/helpers/edits.ts';
import { applyEdits } from './helpers/program-edits.ts';
import { devFreeze } from './qa/rn-dev-freeze.ts';

// D and L: the base revision's program and the current one run side by side
// over one fiber corpus, built separately for each side.
const baseline: { version: number; program: string } = JSON.parse(
  readFileSync(new URL('../fixtures/helpers/baseline.txt', import.meta.url), 'utf8'),
);

type Props = Record<string, unknown>;
type Fiber = {
  tag: number;
  type: unknown;
  key: string | null;
  memoizedProps: unknown;
  memoizedState: unknown;
  stateNode: unknown;
  return: Fiber | null;
  child: Fiber | null;
  sibling: Fiber | null;
  alternate: Fiber | null;
};
type Spec = {
  host?: string;
  name?: string;
  text?: string;
  tag?: number;
  props?: Props;
  stateNode?: unknown;
  children?: Spec[];
};
type Corpus = { roots: Fiber[]; fibers: Fiber[]; calls: string[] };
type Api = Record<string, (...args: unknown[]) => unknown>;
type Side = {
  api: Api;
  sandbox: Record<string, unknown>;
  corpus: Corpus;
  clock: { now: number };
  timers: Map<number, { at: number; run: () => void }>;
  advance: (ms: number) => void;
};

function measured(x: number, y: number, width: number, height: number) {
  const box = (done: (...values: number[]) => void) => done(x, y, width, height);
  return { canonical: { publicInstance: { measureInWindow: box, measure: box } } };
}

function build(spec: Spec, parent: Fiber | null, fibers: Fiber[]): Fiber {
  const fiber: Fiber = {
    tag: spec.tag ?? (spec.text !== undefined ? 6 : spec.host !== undefined ? 5 : 0),
    type:
      spec.text !== undefined
        ? null
        : spec.host !== undefined
          ? spec.host
          : { displayName: spec.name ?? 'Anonymous' },
    key: null,
    memoizedProps: spec.text !== undefined ? spec.text : (spec.props ?? {}),
    memoizedState: null,
    stateNode:
      spec.stateNode !== undefined
        ? spec.stateNode
        : spec.host !== undefined
          ? measured(0, fibers.length * 10, 100, 10)
          : null,
    return: parent,
    child: null,
    sibling: null,
    alternate: null,
  };
  fibers.push(fiber);
  let previous: Fiber | null = null;
  for (const childSpec of spec.children ?? []) {
    const child = build(childSpec, fiber, fibers);
    if (previous) previous.sibling = child;
    else fiber.child = child;
    previous = child;
  }
  return fiber;
}

function handler(calls: string[], label: string) {
  return function (this: unknown, ...args: unknown[]) {
    calls.push(`${label}:${typeof this}:${args.length}`);
  };
}

function nested(depth: number, leaf: Props): unknown {
  let style: unknown = leaf;
  for (let level = 0; level < depth; level++) style = [style];
  return style;
}

function expoImageState(attributes: Props) {
  return {
    canonical: {
      viewConfig: { uiViewClassName: 'ViewManagerAdapter_ExpoImage', validAttributes: attributes },
      publicInstance: measured(0, 300, 40, 40).canonical.publicInstance,
    },
  };
}

// Each scenario returns a fresh tree; the two sides never share an object.
const SCENARIOS: Record<string, (calls: string[], frozen: boolean) => Spec> = {
  mixed: (calls, frozen) => {
    const freeze = <T extends object>(value: T): T => (frozen ? devFreeze(value) : value);
    return {
      name: 'App',
      children: [
        {
          host: 'RCTView',
          props: { testID: 'screen', style: freeze({ flex: 1 }) },
          children: [
            {
              host: 'RCTText',
              props: { testID: 'title', accessibilityRole: 'header' },
              children: [{ text: 'Welcome back' }],
            },
            {
              name: 'MyButton',
              props: { onPress: handler(calls, 'continue'), testID: 'continue-wrapper' },
              children: [
                {
                  host: 'RCTView',
                  props: {
                    testID: 'continue',
                    accessible: true,
                    accessibilityRole: 'button',
                    accessibilityLabel: 'Continue',
                    accessibilityState: freeze({ disabled: false }),
                    onPress: handler(calls, 'continue-host'),
                    style: freeze([freeze({ zIndex: 2 }), [freeze({ pointerEvents: 'box-none' })]]),
                  },
                  children: [{ host: 'RCTText', props: {}, children: [{ text: 'Continue' }] }],
                },
              ],
            },
            {
              host: 'RCTSinglelineTextInputView',
              props: {
                testID: 'email',
                placeholder: 'Email address',
                value: 'person@example.test',
                editable: true,
                onChangeText: handler(calls, 'email-change'),
                pointerEvents: 'auto',
              },
            },
            {
              host: 'RCTImageView',
              props: { testID: 'avatar', accessibilityLabel: 'Avatar' },
            },
            {
              host: 'RCTSwitch',
              props: {
                testID: 'remember',
                value: true,
                onChange: handler(calls, 'switch'),
              },
            },
            {
              host: 'RCTScrollView',
              props: { testID: 'list', style: freeze({ zIndex: 'high' }) },
              children: [
                {
                  host: 'RCTView',
                  props: {
                    testID: 'row-1',
                    onPress: handler(calls, 'row-1'),
                    style: nested(40, { pointerEvents: 'none' }),
                  },
                  children: [{ host: 'RCTText', props: {}, children: [{ text: 'First row' }] }],
                },
                {
                  host: 'RCTView',
                  props: {
                    testID: 'row-2',
                    onPress: handler(calls, 'row-2'),
                    pointerEvents: 'sideways',
                    style: [null, false, { zIndex: Infinity }],
                  },
                },
              ],
            },
            { host: 'constructor', props: { testID: 'proto-constructor' } },
            { host: 'toString', props: { testID: 'proto-to-string' } },
            { name: 'Text', props: { testID: 'composite-text' } },
            {
              host: 'RCTModalHostView',
              props: { testID: 'sheet', visible: true },
              children: [
                {
                  host: 'RCTView',
                  props: { testID: 'sheet-close', onPress: handler(calls, 'close') },
                  children: [{ host: 'Text', props: {}, children: [{ text: 'Close' }] }],
                },
              ],
            },
          ],
        },
      ],
    };
  },
  expoImage: (calls) => ({
    name: 'Gallery',
    children: [
      {
        host: 'ViewManagerAdapter_ExpoImage',
        props: {
          testID: 'picture',
          placeholder: [{ uri: 'image-source' }],
          onPress: handler(calls, 'picture'),
        },
        stateNode: expoImageState({ source: true, placeholder: { process: () => 'x' } }),
      },
    ],
  }),
  expoImageInput: () => ({
    name: 'Search',
    children: [
      {
        host: 'ViewManagerAdapter_ExpoImage',
        props: { testID: 'search-picture', role: 'searchbox', placeholder: [{ uri: 'image' }] },
        stateNode: expoImageState({ source: true, placeholder: true }),
      },
    ],
  }),
  frozenPropsBag: (calls) => ({
    name: 'Frozen',
    children: [
      {
        host: 'RCTView',
        props: devFreeze({ testID: 'frozen', onPress: handler(calls, 'frozen') }),
      },
    ],
  }),
  refusedAccessor: () => {
    const props: Props = { testID: 'trap' };
    Object.defineProperty(props, 'accessibilityLabel', { enumerable: true, get: () => 'Trap' });
    return { name: 'Trap', children: [{ host: 'RCTView', props }] };
  },
  privateInput: (calls) => ({
    name: 'Form',
    children: [
      {
        host: 'TextInput',
        props: {
          testID: 'password',
          value: 'hunter2',
          secureTextEntry: true,
          onChangeText: handler(calls, 'pw'),
        },
      },
      {
        name: 'TextInput',
        props: {
          testID: 'name',
          value: '',
          placeholder: 'Name',
          onChangeText: handler(calls, 'name'),
        },
        children: [
          {
            host: 'AndroidTextInput',
            props: {
              testID: 'name',
              text: '',
              value: '',
              placeholder: 'Name',
              onChangeText: handler(calls, 'name'),
            },
          },
        ],
      },
    ],
  }),
};

function corpusFor(scenario: string, frozen: boolean): Corpus {
  const calls: string[] = [];
  const fibers: Fiber[] = [];
  const root = build(SCENARIOS[scenario]!(calls, frozen), null, fibers);
  return { roots: [root], fibers, calls };
}

function sideFor(program: string, corpus: Corpus): Side {
  const clock = { now: 1_700_000_000_000 };
  const timers = new Map<number, { at: number; run: () => void }>();
  let timerId = 0;
  class ClockDate extends Date {
    constructor(...args: [number?]) {
      super(args.length > 0 ? args[0]! : clock.now);
    }
    static override now() {
      return clock.now;
    }
  }
  const sandbox: Record<string, unknown> = {
    Array,
    Object,
    JSON,
    Map,
    Set,
    WeakSet,
    WeakMap,
    Error,
    Date: ClockDate,
    parseInt,
    parseFloat,
    String,
    Number,
    Boolean,
    RegExp,
    Symbol,
    Promise,
    setTimeout: (run: () => void, ms: number) => {
      timers.set(++timerId, { at: clock.now + (ms || 0), run });
      return timerId;
    },
    clearTimeout: (id: number) => timers.delete(id),
    console: { log() {}, error() {}, warn() {}, info() {}, debug() {} },
  };
  sandbox.globalThis = sandbox;
  const fiberRoots = new Set(corpus.roots.map((current) => ({ current })));
  sandbox.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    renderers: new Map([[1, {}]]),
    getFiberRoots: (id: number) => (id === 1 ? fiberRoots : new Set()),
  };
  vm.createContext(sandbox);
  vm.runInContext(program, sandbox);
  const advance = (ms: number) => {
    clock.now += ms;
    for (const [id, timer] of [...timers].sort((a, b) => a[1].at - b[1].at)) {
      if (timer.at > clock.now || !timers.has(id)) continue;
      timers.delete(id);
      timer.run();
    }
  };
  return { api: sandbox.__QAREN as Api, sandbox, corpus, clock, timers, advance };
}

function snapshot(value: unknown): unknown {
  if (typeof value === 'function') return `[function ${value.name}]`;
  if (value === undefined) return '[undefined]';
  if (typeof value === 'number' && !Number.isFinite(value)) return String(value);
  if (Array.isArray(value)) return value.map(snapshot);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, snapshot(v)]));
  }
  return value;
}

async function settle() {
  for (let turn = 0; turn < 4; turn++) await Promise.resolve();
}

// One adapter per API: the return kind is recorded before anything is awaited.
async function call(side: Side, name: string, args: unknown[]): Promise<unknown> {
  let result: unknown;
  try {
    result = side.api[name]!(...args);
  } catch (error) {
    return { threw: error instanceof Error ? error.message : String(error) };
  }
  const kind =
    result && typeof (result as Promise<unknown>).then === 'function' ? 'promise' : 'sync';
  if (kind === 'promise') {
    try {
      result = await result;
    } catch (error) {
      return { kind, rejected: error instanceof Error ? error.message : String(error) };
    }
  }
  return { kind, result: snapshot(result), calls: [...side.corpus.calls] };
}

const ODD_FIBERS: unknown[] = [
  undefined,
  null,
  {},
  { type: null },
  { type: 'constructor' },
  { type: '__proto__' },
  { type: 'hasOwnProperty' },
  { tag: 6, type: 'RCTText' },
  { tag: 5, type: 'RCTTextInput' },
  { type: { displayName: 5 } },
  { type: { name: 'Image' } },
  { type: { displayName: '', name: 'Switch' } },
  { type: 7 },
  { type: true },
];

async function trace(program: string, scenario: string, frozen: boolean) {
  const side = sideFor(program, corpusFor(scenario, frozen));
  const steps: Array<[string, unknown]> = [];
  const record = async (label: string, name: string, ...args: unknown[]) => {
    steps.push([label, await call(side, name, args)]);
  };
  const { fibers } = side.corpus;
  for (const [index, fiber] of [...fibers, ...ODD_FIBERS].entries()) {
    await record(`hostKind ${index}`, '__hostKind', fiber);
  }
  for (const [index, fiber] of fibers.entries()) {
    await record(`role ${index}`, '__role', fiber);
  }
  await record('match', '__match', 'Continue', 'Continue');
  for (const opts of [
    { interactiveOnly: true },
    { interactiveOnly: true, semanticEvidence: true },
    { interactiveOnly: true, semanticEvidence: true, typographyEvidence: true },
  ]) {
    await record(`tree ${JSON.stringify(opts)}`, 'getTree', opts);
  }
  for (const typography of [false, true]) {
    const begin = await call(side, 'beginQaCapture', [typography]);
    steps.push([`capture ${typography}`, begin]);
    await settle();
    const id = (begin as { result?: { id?: string } }).result?.id;
    await record(`read ${typography}`, 'readQaCapture', id);
  }
  await record('read email', 'readInputValue', 'email');
  await record('read password', 'readInputValue', 'password', { private: true });
  await record('set email', 'setInputValue', 'email', 'a');
  await record('clear email', 'clearInputValue', 'email');
  await record('dismiss', 'dismissKeyboard');
  return steps;
}

function withoutVersion(program: string, steps: Array<[string, unknown]>) {
  return JSON.parse(
    JSON.stringify(steps)
      .split(`"__v":${program === baseline.program ? baseline.version : HELPERS_VERSION}`)
      .join('"__v":0'),
  );
}

// Version 110 adds one value-free digest fact to private QA captures only, a text input whose own TextInput and host hold nothing;
// every public read and every other captured read is the base's.
const QA_CAPTURE_STEP = /^(?:capture|read) (?:true|false)$/u;
function withoutEmptyFact(steps: Array<[string, unknown]>): Array<[string, unknown]> {
  return steps.map(([label, value]) =>
    QA_CAPTURE_STEP.test(label)
      ? [label, JSON.parse(JSON.stringify(value).replaceAll(',\\"empty\\":true', ''))]
      : [label, value],
  );
}

test('D: the current helpers add the emptiness fact only to QA captures of a controlled input holding nothing', async () => {
  const steps = await trace(INJECTED_HELPERS, 'privateInput', false);
  const captured = JSON.stringify(steps.filter(([label]) => QA_CAPTURE_STEP.test(label)));
  assert.match(
    captured,
    /\\"testID\\":\\"name\\",\\"placeholder\\":\\"Name\\"[^}]*\\"empty\\":true/u,
  );
  assert.doesNotMatch(captured, /\\"testID\\":\\"password\\"[^}]*\\"empty\\"/u);
  assert.doesNotMatch(
    JSON.stringify(steps.filter(([label]) => !QA_CAPTURE_STEP.test(label))),
    /empty/u,
  );
  assert.doesNotMatch(
    JSON.stringify(await trace(baseline.program, 'privateInput', false)),
    /empty/u,
  );
});

for (const scenario of Object.keys(SCENARIOS)) {
  for (const frozen of scenario === 'mixed' ? [false, true] : [false]) {
    test(`D: ${scenario}${frozen ? ' (dev-frozen props)' : ''} reads the same through every API`, async () => {
      const base = withoutVersion(
        baseline.program,
        await trace(baseline.program, scenario, frozen),
      );
      const current = withoutEmptyFact(
        withoutVersion(INJECTED_HELPERS, await trace(INJECTED_HELPERS, scenario, frozen)),
      );
      assert.deepEqual(current, base);
    });
  }
}

test('D: the corpus reaches the moved reads and host kinds', async () => {
  const steps = await trace(INJECTED_HELPERS, 'mixed', true);
  const text = JSON.stringify(steps);
  for (const kind of ['text', 'textinput', 'image', 'switch', 'scrollview', 'modal']) {
    assert.match(text, new RegExp(`"result":"${kind}"`), kind);
  }
  assert.match(text, /"state":"ready"/);
  // Touch facts, style walks and the frozen-value reads land in the capture's host evidence.
  assert.match(
    text,
    /\\"testID\\":\\"continue\\"[^}]*\\"pointerEvents\\":\\"box-none\\",\\"zIndex\\":2/,
  );
  assert.match(text, /\\"testID\\":\\"email\\"[^}]*\\"pointerEvents\\":\\"auto\\"/);
  const image = JSON.stringify(await trace(INJECTED_HELPERS, 'expoImage', false));
  assert.match(image, /"state":"ready"/);
  assert.match(
    JSON.stringify(await trace(INJECTED_HELPERS, 'expoImageInput', false)),
    /digest-prop-opaque/,
  );
  const refused = JSON.stringify(await trace(INJECTED_HELPERS, 'refusedAccessor', false));
  assert.match(refused, /"state":"refused"/);
});

test('D: a reply over the reply limit is replaced by its length on both sides', async () => {
  const label = 'x'.repeat(6_000);
  const screen: Spec = {
    name: 'App',
    children: Array.from({ length: 199 }, (_, index) => ({
      host: 'RCTView',
      props: { testID: `row-${index}`, accessibilityRole: 'button', accessibilityLabel: label },
    })),
  };
  const replies = await Promise.all(
    [baseline.program, INJECTED_HELPERS].map((program) => {
      const fibers: Fiber[] = [];
      const corpus = { roots: [build(screen, null, fibers)], fibers, calls: [] };
      return call(sideFor(program, corpus), 'getTree', [{ interactiveOnly: true }]);
    }),
  );
  assert.deepEqual(replies[1], replies[0]);
  const reply = JSON.parse((replies[1] as { result: string }).result);
  assert.deepEqual(Object.keys(reply), ['__agent_truncated', 'originalLength']);
  assert.ok(reply.originalLength > 999_999);
});

test('L: replacing the base helpers in one context retires their capture slot', async () => {
  const side = sideFor(baseline.program, corpusFor('mixed', false));
  const old = side.api;
  assert.equal(old.__v, baseline.version);
  const pending = old.beginQaCapture!(true) as { id: string; state: string };
  const oldTimers = side.timers.size;

  vm.runInContext(INJECTED_HELPERS, side.sandbox);
  const current = side.sandbox.__QAREN as Api;
  assert.notEqual(current, old);
  assert.equal(current.__v, HELPERS_VERSION);
  assert.ok(HELPERS_VERSION > baseline.version);
  assert.equal(Object.keys(side.sandbox).filter((key) => key === '__QAREN').length, 1);

  const before = JSON.stringify(snapshot(current));
  assert.ok(oldTimers > 0);
  assert.doesNotThrow(() => side.advance(5_000));
  await settle();
  assert.equal(side.timers.size, 0);
  assert.equal(JSON.stringify(snapshot(current)), before);
  assert.equal(side.sandbox.__QAREN, current);
  assert.equal((current.readQaCapture!(pending.id) as { state: string }).state, 'refused');

  assert.deepEqual(side.corpus.calls, []);
});

// The root scan's move to a typed module changes nothing a caller can see: a scan started inside another replaces the
// shared scan record, and every read of the hook, the registry and the clock stays in its order.
type Hook = { renderers?: Map<number, object>; getFiberRoots: (id: number) => unknown };
type Nested = {
  side: Side;
  hook: Hook;
  /** Adds a fiber the nested scan reached to the compared log. */
  reached: (fiber: unknown, rendererId: number) => void;
  /** True while the armed scan of the outer call runs, false inside the nested one. */
  armed: () => boolean;
  inner: () => boolean;
};

const screenOf = (testID: string): Spec => ({
  name: testID,
  children: [{ host: 'RCTView', props: { testID, onPress: () => {} } }],
});

function scanSide(program: string) {
  const fibers: Fiber[] = [];
  const roots = ['first', 'second', 'third'].map((id) => build(screenOf(id), null, fibers));
  const side = sideFor(program, { roots: [], fibers, calls: [] });
  return { side, roots: roots.map((current) => new Set([{ current }])) };
}

// getTree({ interactiveOnly: true }) scans three times and its verdict reads the third record. The nested scan runs
// once, at the first renderer read of the outer call's scan number `at`.
async function nestedScan(
  program: string,
  at: number,
  nest: (world: Nested) => void,
  { registered = [1, 2], empty = false, fail = (_world: Nested, _id: number): boolean => false },
) {
  const { side, roots } = scanSide(program);
  const log: Array<number | string> = [];
  let outerScans = -1;
  let depth = 0;
  let nestedRuns = 0;
  const hook: Hook = {
    renderers: new Map(registered.map((id) => [id, {}])),
    getFiberRoots(id) {
      log.push(id);
      if (depth === 0 && id === 1) outerScans++;
      if (fail(world, id)) throw new Error(`renderer ${id} failed`);
      if (nestedRuns === 0 && outerScans === at) {
        nestedRuns++;
        depth++;
        nest(world);
        depth--;
      }
      return empty ? new Set() : (roots[id - 1] ?? new Set());
    },
  };
  const world: Nested = {
    side,
    hook,
    reached: (fiber, rendererId) => log.push(`${rendererId}:${fibers.indexOf(fiber as Fiber)}`),
    armed: () => depth === 0 && outerScans === at,
    inner: () => depth > 0,
  };
  side.sandbox.__REACT_DEVTOOLS_GLOBAL_HOOK__ = hook;
  const reply = await call(side, 'getTree', [{ interactiveOnly: true }]);
  assert.equal(nestedRuns, 1, 'the nested scan ran');
  return JSON.stringify([reply, log]).replace(/\\"__v\\":\d+/gu, '');
}

type Found = Array<{ fiber: unknown; rendererId: number }>;

const scanAll = ({ side, reached }: Nested): void => {
  for (const { fiber, rendererId } of side.api.__findAllRootFibers!() as Found)
    reached(fiber, rendererId);
};

const NESTED_CASES: Record<string, (program: string) => Promise<string[]>> = {
  'the outer scan meets a renderer error after a clean inner scan': (program) =>
    Promise.all(
      [1, 2].map((at) =>
        nestedScan(program, at, scanAll, { fail: (world, id) => id === 2 && world.armed() }),
      ),
    ),
  'the inner scan is cut short by its callback and the outer completes': async (program) => [
    await nestedScan(
      program,
      2,
      ({ side, reached }) =>
        side.api.__forEachRootFiber!((fiber: unknown, rendererId: number) => {
          reached(fiber, rendererId);
          return true;
        }),
      {},
    ),
  ],
  'the inner scan exits early without a registry and the outer completes': async (program) => [
    await nestedScan(
      program,
      2,
      (world) => {
        const { renderers } = world.hook;
        world.hook.renderers = undefined;
        scanAll(world);
        world.hook.renderers = renderers;
      },
      {},
    ),
  ],
  'no renderer has roots and the outer scan meets an error after a clean inner scan': async (
    program,
  ) => [
    await nestedScan(program, 0, scanAll, {
      empty: true,
      fail: (world, id) => id === 2 && world.armed(),
    }),
  ],
  'the inner scan alone meets an error and its callback throws': async (program) => [
    await nestedScan(
      program,
      2,
      ({ side, reached }) =>
        side.api.__forEachRootFiber!((fiber: unknown, rendererId: number) => {
          reached(fiber, rendererId);
          throw new Error('callback failed');
        }),
      {},
    ),
  ],
  'a hook getter that scans once while it is read': (program) =>
    Promise.all([0, 1, 2, 3].map((at) => scanFromHookGetter(program, at))),
};

async function scanFromHookGetter(program: string, at: number): Promise<string> {
  const { side, roots } = scanSide(program);
  const log: Array<number | string> = [];
  let hookReads = 0;
  let depth = 0;
  let nestedRuns = 0;
  const hook: Hook = {
    renderers: new Map([
      [1, {}],
      [2, {}],
    ]),
    getFiberRoots(id) {
      log.push(id);
      if (depth > 0 && id === 2) throw new Error('renderer 2 failed');
      return roots[id - 1] ?? new Set();
    },
  };
  Object.defineProperty(side.sandbox, '__REACT_DEVTOOLS_GLOBAL_HOOK__', {
    configurable: true,
    get() {
      if (depth === 0 && hookReads++ === at) {
        nestedRuns++;
        depth++;
        for (const { fiber, rendererId } of side.api.__findAllRootFibers!() as Found)
          log.push(`${rendererId}:${fibers.indexOf(fiber as Fiber)}`);
        depth--;
      }
      return hook;
    },
  });
  const reply = await call(side, 'getTree', [{ interactiveOnly: true }]);
  assert.equal(nestedRuns, 1, 'the nested scan ran');
  return JSON.stringify([reply, log]).replace(/\\"__v\\":\d+/gu, '');
}

for (const [label, run] of Object.entries(NESTED_CASES)) {
  test(`D: a scan inside a scan reads as before when ${label}`, async () => {
    assert.deepEqual(await run(INJECTED_HELPERS), await run(baseline.program));
  });
}

// The program as it read before the root scan left the text: the base fixture with every declared edit but that move's.
// Later versions read the clock for a capture's fade facts, so the fixture itself counts fewer reads.
const beforeScanMove = (): string =>
  applyEdits(baseline.program, {
    removals: DECLARED_EDITS.removals.filter(({ name }) => !SCAN_DECLARATIONS.includes(name)),
    replacements: DECLARED_EDITS.replacements.filter(({ from }) => from !== 'lastRootScan.'),
    insertion: {
      after: DECLARED_EDITS.insertion.after,
      text: SCAN_ALIASES.reduce(
        (text, name) => text.replace(`  var ${name} = __rt.${name};\n`, ''),
        DECLARED_EDITS.insertion.text,
      ),
    },
  }).replace(RUNTIME_MARKER, buildRuntimeFragment);

// Every Date.now() read moves the clock by `step`, so one read more or fewer changes where a deadline falls.
async function underStepClock(program: string, step: number, name: string, args: unknown[]) {
  const { side, roots } = scanSide(program);
  const log: number[] = [];
  let reads = 0;
  let terminal: unknown;
  side.sandbox.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    renderers: new Map([
      [1, {}],
      [2, {}],
      [3, {}],
    ]),
    getFiberRoots(id: number) {
      log.push(id);
      return roots[id - 1] ?? new Set();
    },
  };
  const SandboxDate = side.sandbox.Date as { now: () => number };
  SandboxDate.now = () => {
    reads++;
    side.clock.now += step;
    return side.clock.now;
  };
  const reply = await call(side, name, args);
  const begun = (reply as { result?: { id?: string; state?: string } }).result;
  let state = begun?.state;
  for (let turn = 0; state === 'pending' && turn < 20; turn++) {
    side.advance(100);
    await settle();
    terminal = await call(side, 'readQaCapture', [begun!.id]);
    state = (terminal as { result: { state: string } }).result.state;
  }
  assert.notEqual(state, 'pending', 'the capture settled');
  return JSON.stringify([reply, terminal, reads, log])
    .replace(/\\"__v\\":\d+/gu, '')
    .replace(/"id":"[0-9a-f]+"/gu, '');
}

test('D: capture deadlines, clock reads and visit order hold under a clock that moves on every read', async () => {
  const before = beforeScanMove();
  const replies: string[] = [];
  for (const [name, args] of [
    ['beginQaCapture', [false]],
    ['beginQaCapture', [true]],
    ['getTree', [{ interactiveOnly: true, semanticEvidence: true, typographyEvidence: true }]],
  ] as const) {
    for (const step of [0, 1, 2, 3, 5, 8, 13, 21, 34, 55, 89, 144, 233, 377, 610, 1000]) {
      const now = await underStepClock(INJECTED_HELPERS, step, name, [...args]);
      assert.equal(
        now,
        await underStepClock(before, step, name, [...args]),
        `${name} ${JSON.stringify(args)} step ${step}`,
      );
      replies.push(now);
    }
  }
  // The steps must reach captures that end either way, or the comparison proves no deadline.
  for (const state of ['ready', 'refused'])
    assert.ok(
      replies.some((reply) => reply.includes(`"state":"${state}"`)),
      state,
    );
});

// The base program reads the hook and the extra roots from globalThis at each call.
test('D: a replaced global object is scanned as before', async () => {
  const [now, before] = await Promise.all(
    [INJECTED_HELPERS, baseline.program].map(async (program) => {
      const { side, roots } = scanSide(program);
      const hookOf = (index: number) => ({
        renderers: new Map([[1, {}]]),
        getFiberRoots: (id: number) => (id === 1 ? roots[index]! : new Set()),
      });
      side.sandbox.__REACT_DEVTOOLS_GLOBAL_HOOK__ = hookOf(0);
      // One scan first, so a global object held from an earlier call would show.
      side.api.__findAllRootFibers!();
      const [replacement] = roots[2]!;
      side.sandbox.replacement = {
        __REACT_DEVTOOLS_GLOBAL_HOOK__: hookOf(1),
        __QAREN_EXTRA_ROOTS__: () => [{ _reactInternals: replacement!.current }],
      };
      vm.runInContext('globalThis = replacement', side.sandbox);
      const found = (side.api.__findAllRootFibers!() as Found).map(({ fiber, rendererId }) => [
        rendererId,
        side.corpus.fibers.indexOf(fiber as Fiber),
      ]);
      // Copied out of the sandbox, whose arrays are never strictly equal to this realm's.
      return JSON.parse(JSON.stringify(found)) as number[][];
    }),
  );
  assert.deepEqual(
    now!.map(([rendererId]) => rendererId),
    [1, -1],
  );
  assert.deepEqual(now, before);
});
