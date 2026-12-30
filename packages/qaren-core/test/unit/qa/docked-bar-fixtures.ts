// Screens of the iOS Test App with a bar of its own (React Native's InputAccessoryView) docked on the open keyboard, as
// the runner and React reported them. The character keys and unnamed wrappers of the app's own window are left out, and
// so are React's views outside the bars. React lists every bar of the app, docked or not; `row` and `box` keep the docked
// one alone. `controls` lists what React says of the buttons of a bar that give no testID; `row` alone has such buttons.
import { readFileSync } from 'node:fs';
import { captureScreen } from '../../../dist/qa/capture.js';
import type { Screen } from '../../../dist/qa/screen.js';
import { rawHosts, type Frame, type HostFact } from './paint-cover-fixtures.ts';

export type BarRow = [
  parent: number | null,
  type: string,
  testID: string | null,
  label: string | null,
  frame: Frame,
  hittable: boolean,
];
export interface BarScreen {
  // The reading a step polls, and the one that lists every view.
  short: BarRow[];
  everyView: BarRow[];
  hosts: HostFact[];
  controls?: { role: string; text: string; hostIndex: number }[];
  // What React says of the words of a text, by host. The recordings leave it out.
  words?: Record<number, ReturnType<typeof textFacts>>;
}

// A text as React's reader reports it, or one that it could not read whole.
export const textFacts = (content?: string, authoredLabel = 'absent') => ({
  accessibility: { accessible: 'true', authoredLabel },
  text:
    content === undefined
      ? { kind: 'unsupported' }
      : {
          kind: 'block',
          content,
          runs: [{ start: 0, end: content.length, fontSize: 14 }],
          scaling: { allowFontScaling: true, maxFontSizeMultiplier: 0 },
        },
});

const bars = (phone: string): Record<string, BarScreen> =>
  JSON.parse(
    readFileSync(
      new URL(`../../fixtures/keyboard-cover/docked-bars-${phone}.json`, import.meta.url),
      'utf8',
    ),
  ).bars;

export const recordedBar = (name: string, phone: 'iphone-17' | 'iphone-se' = 'iphone-17') =>
  structuredClone(bars(phone)[name]);

function hostEvidence(bar: BarScreen) {
  const evidence = rawHosts(bar);
  for (const node of evidence.typography.nodes) Object.assign(node, bar.words?.[node.hostIndex]);
  return evidence;
}

export async function barReading(
  bar: BarScreen,
  read: 'short' | 'everyView',
  withReact = read === 'everyView',
): Promise<Screen> {
  const nodes = bar[read].map(([parentIndex, type, testID, label, frame, hittable], index) => {
    const [x, y, width, height] = frame;
    return {
      ref: `@${index}`,
      index,
      ...(parentIndex === null ? {} : { parentIndex }),
      type,
      ...(testID ? { identifier: testID } : {}),
      ...(label ? { label } : {}),
      hittable,
      rect: { x, y, width, height },
    };
  });
  return captureScreen({
    everyView: read === 'everyView',
    requirePrivateInputs: true,
    native: async () => ({
      nodes,
      truncated: false,
      normalizationDroppedNodes: 0,
      snapshotVerdict: { state: 'ok', nodeCount: nodes.length, refMapUpdated: true, reasons: [] },
      keyboardVisible: true,
    }),
    // A walk reads React's hosts with every view only, and its controls each time.
    react: async () => ({
      interactive: structuredClone(bar.controls ?? []),
      ...(withReact ? { hostEvidence: hostEvidence(bar) } : {}),
    }),
  });
}
