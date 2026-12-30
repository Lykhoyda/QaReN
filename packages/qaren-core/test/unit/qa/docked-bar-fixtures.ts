// Screens of the iOS Test App with a bar of its own (React Native's InputAccessoryView) docked on the open keyboard, as
// the runner and React reported them. The character keys and unnamed wrappers of the app's own window are left out, and
// so are React's views outside the bars. React lists every bar of the app, docked or not; `row` and `box` keep the docked
// one alone. `controls` lists what React says of the buttons of a bar that give no testID; `row` alone has such buttons.
// `observed` lists the rows of everyView that iOS called hittable in its presence reading of the same screen; `tools` and
// `note` alone have it.
import { readFileSync } from 'node:fs';
import { captureScreen } from '../../../dist/qa/capture.js';
import { validateReactHostEvidence } from '../../../dist/qa/screen.js';
import type { DigestEntry, Screen } from '../../../dist/qa/screen.js';
import { rawHosts, type Frame, type HostFact } from './paint-cover-fixtures.ts';
import { nativeCapture } from './platform-presence-fixtures.ts';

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
  observed?: number[];
  controls?: DigestEntry[];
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

// The view iOS docks a bar in, as the runner's ordinary reading leaves it out when iOS gives it no label.
export const unheld = (rows: BarRow[]): BarRow[] => {
  const [holder] = rows.findLast(([, , testID]) => testID === 'inputView')!;
  const at = (i: number | null) => (i === null || i < holder! ? i : i - 1);
  return rows.flatMap(([on, ...row], i): BarRow[] =>
    i === holder ? [] : [[on === holder ? rows[holder!][0] : at(on), ...row]],
  );
};

/** React's layout of the screen, as the read that a Tap takes beside the screen returns it. */
export const barLayout = (bar: BarScreen) => validateReactHostEvidence(hostEvidence(bar));

// [withReact] is `views` for an ordinary reading of a walk, which has React's views without their layout.
export async function barReading(
  bar: BarScreen,
  read: 'short' | 'everyView' | 'presence',
  withReact: boolean | 'views' = read !== 'short',
): Promise<Screen> {
  const { presenceCapture, snapshotGeneration, nodes: like } = nativeCapture();
  const rows = bar[read === 'short' ? 'short' : 'everyView'];
  const depths: number[] = [];
  const nodes = rows.map(([parentIndex, type, testID, label, frame, hittable], index) => {
    const [x, y, width, height] = frame;
    depths.push(parentIndex === null ? 0 : depths[parentIndex] + 1);
    const holds = type === 'Other' || type === 'NavigationBar' || type === 'Keyboard';
    return {
      ref: `@${index}`,
      index,
      ...(parentIndex === null ? {} : { parentIndex }),
      type,
      ...(testID ? { identifier: testID } : {}),
      ...(label ? { label } : {}),
      hittable,
      rect: { x, y, width, height },
      ...(read === 'presence'
        ? {
            depth: depths[index],
            enabled: true,
            presence: {
              ...like[bar.observed!.includes(index) ? 1 : 0].presence,
              nodeIndex: index,
              labelSource: label ? (holds ? 'descendant' : 'direct') : 'none',
            },
          }
        : {}),
    };
  });
  const { typography, ...views } = hostEvidence(bar);
  return captureScreen({
    appId: presenceCapture.appId,
    everyView: read === 'everyView',
    requirePrivateInputs: true,
    native: async () => ({
      nodes,
      truncated: false,
      normalizationDroppedNodes: 0,
      snapshotVerdict: { state: 'ok', nodeCount: nodes.length, refMapUpdated: true, reasons: [] },
      keyboardVisible: rows.some(([, type]) => type === 'Keyboard'),
      ...(read === 'presence' ? { presenceCapture, snapshotGeneration } : {}),
    }),
    // A walk reads React's layout with every view only, and its controls each time.
    react: async () => ({
      interactive: structuredClone(bar.controls ?? []),
      ...(withReact
        ? { hostEvidence: withReact === 'views' ? views : { ...views, typography } }
        : {}),
      ...(withReact === 'views' || read === 'presence'
        ? { verdict: { state: 'ok', path: 'interactive', complete: true } }
        : {}),
    }),
  });
}
