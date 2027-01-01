// The Test App's raised banner over a button, as iOS and React reported it on an iPhone 17 simulator (iOS 27.2, React
// Native 0.85.3): the exact join() arguments of one read of every view. The banner takes touches, but accessibility does
// not offer it. The keyboard was open then; its windows are left out here, so nothing here is near a keyboard.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { captureScreen } from '../../../dist/qa/capture.js';
import { captureQaReact } from '../../../dist/qa/react-capture.js';
import { join, validateReactHostEvidence } from '../../../dist/qa/screen.js';
import type {
  DigestEntry,
  NativeNode,
  ReactHostEvidence,
  ReactHostObservation,
  Screen,
} from '../../../dist/qa/screen.js';
import {
  layout as layoutOf,
  rawHosts,
  reading,
  recorded as listRecording,
  type Frame,
  type HostFact,
  type Recorded,
} from './paint-cover-fixtures.ts';
import { createSandbox } from '../helpers/inject-harness.js';

type Layout = NonNullable<ReactHostEvidence['typography']>['nodes'][number];

export interface Shown {
  nodes: (NativeNode & { presence?: unknown })[];
  presence: { source: 'xcui-live'; nodes: unknown[] };
  digest: DigestEntry[];
  hosts: ReactHostObservation[];
  layout: Layout[];
}

const rect = ([x, y, width, height]: Frame) => ({ x, y, width, height });

function recorded(): Shown {
  const { joinArgs: a } = JSON.parse(
    readFileSync(
      new URL('../../fixtures/draw-order/ios-raised-banner.json', import.meta.url),
      'utf8',
    ),
  );
  const windows = a.nodes.flatMap((node: NativeNode, i: number) =>
    node.type === 'Window' ? [i] : [],
  );
  const nodes = a.nodes.slice(0, windows[1]);
  return {
    nodes,
    presence: { ...a.nativePresence, nodes: a.nativePresence.nodes.slice(0, nodes.length) },
    digest: a.digest,
    hosts: a.reactHostEvidence.hosts,
    layout: a.reactHostEvidence.typography.nodes,
  };
}

export const hostOf = ({ hosts }: Shown, testID: string): number => {
  const at = hosts.findIndex((host) => host.testID === testID);
  assert.ok(at >= 0, `React has a view with the testID ${testID}`);
  return at;
};

// Moves one view of the recording, on iOS and in React.
export function place(shown: Shown, testID: string, frame: Frame): void {
  shown.layout[hostOf(shown, testID)].rect = rect(frame);
  const node = shown.nodes.find(({ identifier }) => identifier === testID);
  if (node) node.rect = rect(frame);
}

// Native omission can mean a fade or an overhang. React evidence distinguishes the two.
export function unlist(shown: Shown, testID: string): void {
  const at = shown.nodes.findIndex(({ identifier }) => identifier === testID);
  assert.ok(at >= 0 && !shown.nodes.some(({ parentIndex }) => parentIndex === at));
  shown.nodes.splice(at, 1);
  shown.presence.nodes.splice(at, 1);
  shown.nodes.forEach((node, index) => {
    node.index = index;
    if (node.parentIndex !== undefined && node.parentIndex > at) node.parentIndex -= 1;
  });
}

const evidence = ({ hosts, layout }: Shown, typography: boolean) => ({
  complete: true,
  hosts,
  ...(typography
    ? {
        typography: {
          version: 1,
          complete: true,
          durationMs: 1,
          coordinateSpace: 'window-points',
          nodes: layout,
        },
      }
    : {}),
});

/** The layout read of the recorded views by the program QaReN runs inside the app. */
export async function programLayout({ hosts, layout }: Shown): Promise<ReactHostEvidence> {
  const fibers = hosts.map(({ testID, nativeID, pointerEvents, zIndex, ...host }, i) => ({
    tag: 5,
    type: layout[i].hostType,
    memoizedProps: {
      testID,
      nativeID,
      pointerEvents,
      ...(host.capabilities.press ? { onClick: () => undefined } : {}),
      style: { zIndex, ...(host.ownLayer ? { isolation: 'isolate' } : {}) },
    },
    stateNode: {
      measureInWindow: (cb: (...frame: number[]) => void) => {
        const { x, y, width, height } = layout[i].rect!;
        cb(x, y, width, height);
      },
    },
    return: null as unknown,
    child: null as unknown,
    sibling: null as unknown,
  }));
  const childrenOf = (parent: number | null) =>
    [...fibers.keys()]
      .filter((i) => layout[i].parentHostIndex === parent)
      .sort((a, b) => hosts[a].order! - hosts[b].order!)
      .map((i) => fibers[i]);
  fibers.forEach((fiber, i) => {
    const children = childrenOf(i);
    fiber.child = children[0] ?? null;
    children.forEach((child, at) => {
      child.return = fiber;
      child.sibling = children[at + 1] ?? null;
    });
  });
  const roots = childrenOf(null).map((current) => ({ current }));
  const sandbox = createSandbox();
  Object.assign(sandbox, {
    __REACT_DEVTOOLS_GLOBAL_HOOK__: {
      renderers: new Map([[1, {}]]),
      getFiberRoots: (id: number) => new Set(id === 1 ? roots : []),
    },
  });
  const client = {
    isConnected: true,
    withPrivateHelperWorld: (operation: (evaluate: unknown) => unknown) =>
      operation(async (expression: string) =>
        JSON.parse(JSON.stringify(await vm.runInContext(expression, sandbox))),
      ),
  };
  const read = validateReactHostEvidence(
    (await captureQaReact(client as never, true)).hostEvidence,
  );
  assert.ok(read, 'React evidence the reader takes');
  return read;
}

export interface Reads {
  ordinary: Screen;
  everyView: Screen;
  presence: Screen;
  layout: ReactHostEvidence;
}

// The Test App on iOS 27.2: both presses reached the anonymous button. Keep the two branches at
// the tap point, the keyboard bounds and the changing ref. Even the full read listed only the target there.
export function overhang(field: boolean): Reads {
  const testID = field ? 'note-pressable' : 'cover-target';
  const target: Frame = [20, 470, 362, 44];
  const layer = { order: 0, ownLayer: true } as const;
  const hosts: HostFact[] = [
    [null, 'RCTView', null, target, { order: 2 }],
    [0, 'RCTView', 'cover-outer', [20, 470, 0, 44], { ...layer, order: 1 }],
    [0, 'RCTView', testID, target, layer],
    [1, 'RCTView', 'cover-zero', [20, 470, 0, 0], { ...layer, zIndex: 10 }],
    field
      ? [2, 'RCTView', null, target, { order: 0 }]
      : [2, 'RCTText', null, [20, 483, 362, 18], { ...layer, clips: true }],
    [3, 'RCTView', null, [110, 462, 180, 60], layer],
  ];
  if (field) hosts.push([4, 'RCTSinglelineTextInputView', 'note', target, layer]);
  const raw = rawHosts({ hosts });
  raw.hosts[2].capabilities = { press: true };
  raw.hosts[5].capabilities = { press: true };
  if (field) raw.hosts[6].capabilities = { press: true, fill: true };
  const layout = validateReactHostEvidence(raw);
  assert.ok(layout?.typography?.complete);
  const both = { native: 'complete', react: 'complete' } as const;
  const app = { index: 0, type: 'Application', ref: '@e0', rect: rect([0, 0, 402, 874]) };
  const label = field ? 'Focus note' : 'Save card';
  const button = { type: 'Button', identifier: testID, label, rect: rect(target), hittable: true };
  const entry: DigestEntry = {
    role: 'button',
    testID,
    hostIndex: 2,
    capabilities: { press: true, fill: false },
    ...(field && { inputHostIndices: [6] }),
  };
  const read = (ref: string, evidence: ReactHostEvidence): Screen => ({
    ...join([app, { ...button, index: 1, parentIndex: 0, ref }], [entry], 'app', both, evidence),
    captureCoverage: both,
    keyboardVisible: true,
    keyboardFrame: rect([0, 590, 402, 226]),
    keyboardDrawnTop: field ? 573 : 546,
  });
  const ordinary = read(field ? '@e51' : '@e58', { complete: true, hosts: layout.hosts });
  return { ordinary, everyView: read('@e17', layout), layout, presence: ordinary };
}

/** The four reads a Tap or a Fill may take of the recorded screen, [edit]ed before any of them. */
export async function bannerReads(edit?: (shown: Shown) => void): Promise<Reads> {
  const shown = recorded();
  edit?.(shown);
  const read = (everyView: boolean): Promise<Screen> => {
    const kept = new Map<number, number>();
    const nodes = shown.nodes.flatMap(({ presence: _, ...node }, i) => {
      // The runner keeps an Other with no label or testID out of its ordinary reading.
      if (!everyView && node.type === 'Other' && !node.identifier && !node.label) return [];
      let parent = node.parentIndex;
      while (parent !== undefined && !kept.has(parent)) parent = shown.nodes[parent].parentIndex;
      const index = kept.size;
      kept.set(i, index);
      // The runner numbers each reading by itself, so a view has another ref in a reading of every view.
      const parentIndex = parent === undefined ? undefined : kept.get(parent);
      return [{ ...node, ref: `@e${index}`, index, parentIndex }];
    });
    return captureScreen({
      everyView,
      requirePrivateInputs: true,
      native: async () => ({
        nodes,
        truncated: false,
        normalizationDroppedNodes: 0,
        snapshotVerdict: { state: 'ok', nodeCount: nodes.length, refMapUpdated: true, reasons: [] },
        keyboardVisible: false,
      }),
      react: async () => ({
        interactive: shown.digest,
        truncated: false,
        verdict: { state: 'ok', path: 'interactive', complete: true },
        hostEvidence: evidence(shown, everyView),
      }),
    });
  };
  const layout = validateReactHostEvidence(evidence(shown, true));
  assert.ok(layout?.typography?.complete, 'React evidence the reader takes');
  const both = { native: 'complete', react: 'complete' } as const;
  return {
    ordinary: await read(false),
    everyView: await read(true),
    layout,
    presence: {
      ...join(
        shown.nodes,
        shown.digest,
        'app',
        both,
        layout,
        shown.presence as Parameters<typeof join>[5],
        'complete',
      ),
      captureCoverage: both,
      keyboardVisible: false,
    },
  };
}

/**
 * The Test App's recorded list, longer than its scroll view, after a scroll [up] by that many points. Its raised round
 * button is made a [bar] over the whole width here: by default at the bottom of the list, over the middle of the sixth
 * note until the list moves. An [unnamed] bar has no testID. Two layers over the whole app get no size: only a presence
 * answer tells that they are empty, and the recording kept none. [edit] comes last.
 */
export async function listReads(
  up: number,
  {
    bar = [0, 750, 402, 41],
    unnamed = false,
    edit,
  }: { bar?: Frame; unnamed?: boolean; edit?: (state: Recorded) => void } = {},
): Promise<Reads> {
  const state = listRecording('list');
  const list = state.rows.findIndex(([, type]) => type === 'ScrollView');
  const scroller = state.hosts.findIndex(([, type]) => type === 'RCTScrollView');
  const within = (
    all: readonly (readonly [number | null, ...unknown[]])[],
    i: number,
    top: number,
  ) => {
    for (let at = all[i][0]; at !== null; at = all[at][0]) if (at === top) return true;
    return false;
  };
  state.rows.forEach((row, i) => within(state.rows, i, list) && (row[3][1] -= up));
  state.hosts.forEach(
    (host, i) => within(state.hosts, i, scroller) && host[3] && (host[3][1] -= up),
  );
  const button = state.rows.findIndex(([, , testID]) => testID === 'quick-add-fab');
  const raised = state.hosts.findIndex(([, , testID]) => testID === 'quick-add-fab');
  state.rows[button][3] = bar;
  state.rows.forEach((row, i) => {
    const [, type, , [x, y, width, height]] = row;
    const whole = [x, y, width, height].every((side, at) => side === state.app[at]);
    if (type === 'Other' && whole && !within(state.rows, list, i)) row[3] = [0, 0, 0, 0];
  });
  state.hosts[raised][3] = bar;
  state.hosts[state.hosts[raised][0]!][3] = bar;
  state.rows.find(([, , testID]) => testID === 'profile-note-5')![1] = 'Button';
  if (unnamed) {
    state.rows[button][1] = 'Other';
    state.rows[button][2] = null;
    state.hosts[raised][2] = null;
  }
  edit?.(state);
  const layout = layoutOf(state);
  const [ordinary, everyView] = [await reading(state, false), await reading(state, true)];
  // An ordinary reading carries React's views without their layout.
  ordinary.reactHostEvidence = { complete: true, hosts: layout.hosts };
  // The recording kept no presence answers, so the read that asks for them answers as an ordinary one.
  return { ordinary, everyView, presence: ordinary, layout };
}
