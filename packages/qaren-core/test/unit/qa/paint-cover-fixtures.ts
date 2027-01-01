// Screens recorded on the iOS Test App, kept as frames, types, testIDs and layer facts: no label or text.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { captureScreen } from '../../../dist/qa/capture.js';
import { validateReactHostEvidence } from '../../../dist/qa/screen.js';
import type { Element, ReactHostEvidence, Screen } from '../../../dist/qa/screen.js';

export type Frame = [number, number, number, number];
interface Facts {
  pointerEvents?: string;
  zIndex?: number;
  positionStatic?: true;
  ownLayer?: true;
  clips?: true;
  fade?: 'out' | 'unknown';
  order?: number;
  hidden?: true;
  capabilities?: { press: true };
}
export type RowFact = [
  parent: number | null,
  type: string,
  testID: string | null,
  frame: Frame | null,
  value?: string,
];
export type HostFact = [
  parent: number | null,
  type: string,
  testID: string | null,
  frame: Frame | null,
  facts: Facts,
];
export interface Recorded {
  state: string;
  truth: 'open' | 'covered' | 'both';
  app: Frame;
  rows: RowFact[];
  hosts: HostFact[];
}

export const recorded = (name: string): Recorded =>
  JSON.parse(
    readFileSync(new URL(`../../fixtures/paint-cover/${name}.json`, import.meta.url), 'utf8'),
  );

// The same screen before its keyboard opened: the note clear of the strip above the keys, which has a rule of its own.
export function keyboardClosed(name: string): Recorded {
  const state = recorded(name);
  const windows = state.rows.flatMap(([, type], i) => (type === 'Window' ? [i] : []));
  state.rows.length = windows[1];
  return state;
}

const rect = ([x, y, width, height]: Frame) => ({ x, y, width, height });

export const rawHosts = ({ hosts }: Pick<Recorded, 'hosts'>) => {
  const rootOf = (i: number): number => (hosts[i][0] === null ? i : rootOf(hosts[i][0]!));
  const roots = hosts.flatMap(([parent], i) => (parent === null ? [i] : []));
  return {
    complete: true,
    hosts: hosts.map(([, , testID, , facts]) => ({
      role: null,
      roleSource: 'none',
      capabilities: {},
      ...(testID ? { testID } : {}),
      ...facts,
    })),
    typography: {
      version: 1,
      complete: true,
      durationMs: 1,
      coordinateSpace: 'window-points',
      nodes: hosts.map(([parentHostIndex, hostType, , frame], hostIndex) => ({
        hostIndex,
        parentHostIndex,
        rootIndex: roots.indexOf(rootOf(hostIndex)),
        hostType,
        ...(frame ? { rect: rect(frame) } : {}),
        text: { kind: 'none' },
      })),
    },
  };
};

// React's layout alone, as the first of the two reads returns it.
export function layout(state: Recorded): ReactHostEvidence {
  const evidence = validateReactHostEvidence(rawHosts(state));
  assert.ok(evidence?.typography?.complete, 'React evidence the reader takes');
  return evidence;
}

// The screen of one reading: of every view, with React's layout, or an ordinary one. [labels] by row.
export async function reading(
  state: Recorded,
  everyView: boolean,
  labels: Record<number, string> = {},
): Promise<Screen> {
  const kept = new Map<number, number>();
  const keeper = (row: number | null): number | undefined =>
    row === null ? undefined : (kept.get(row) ?? keeper(state.rows[row][0]));
  const nodes = state.rows.flatMap(([parent, type, testID, frame, value], row) => {
    // The runner keeps an Other with no label or testID out of its ordinary reading.
    if (!everyView && type === 'Other' && !testID && !labels[row]) return [];
    const parentIndex = keeper(parent);
    const index = kept.size;
    kept.set(row, index);
    return {
      ref: `@${row}`,
      index,
      ...(parentIndex === undefined ? {} : { parentIndex }),
      type,
      ...(testID ? { identifier: testID } : {}),
      ...(labels[row] ? { label: labels[row] } : {}),
      ...(value ? { value } : {}),
      hittable: !!frame && frame[2] > 0 && frame[3] > 0,
      ...(frame ? { rect: rect(frame) } : {}),
    };
  });
  return captureScreen({
    everyView,
    requirePrivateInputs: true,
    native: async () => ({
      nodes,
      truncated: false,
      normalizationDroppedNodes: 0,
      snapshotVerdict: { state: 'ok', nodeCount: nodes.length, refMapUpdated: true, reasons: [] },
      keyboardVisible: state.rows.some(([, type]) => type === 'Keyboard'),
    }),
    react: async () => ({
      interactive: [],
      truncated: false,
      verdict: { state: 'ok', path: 'interactive', complete: true },
      ...(everyView ? { hostEvidence: rawHosts(state) } : {}),
    }),
  });
}

const rowAt = (state: Recorded, screen: Screen, index: number): Element => {
  const found = screen.elements.find((e) => e.ref === `@${index}`);
  assert.ok(found, `row ${index} of the recording is on the screen`);
  return found;
};

export function elementOf(state: Recorded, screen: Screen, testID: string): Element {
  const at = state.rows.flatMap(([, , id], index) => (id === testID ? [index] : []));
  assert.equal(at.length, 1, `one iOS row with the testID ${testID}`);
  return rowAt(state, screen, at[0]);
}

// The title of the navigation bar: iOS lists it, React has no view of it.
export function titleOf(state: Recorded, screen: Screen): Element {
  const at = state.rows.findIndex(
    ([parent, type]) =>
      type === 'StaticText' && parent !== null && state.rows[parent][1] === 'NavigationBar',
  );
  return rowAt(state, screen, at);
}
