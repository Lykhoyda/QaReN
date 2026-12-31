import { readFileSync } from 'node:fs';
import { join, type Screen } from '../../dist/qa/screen.js';

export const untitled = [
  'untitled-alerts-different',
  'untitled-alerts-identical',
  'untitled-sheet',
] as const;

export type UntitledNode = {
  index: number;
  parentIndex?: number;
  depth: number;
  type: string;
  label?: string;
  identifier?: string;
  value?: string;
  rect: { x: number; y: number; width: number; height: number };
  enabled: boolean;
  hittable: boolean;
};

export const untitledScreen = (
  name: (typeof untitled)[number],
): { openAlerts: number; tree: UntitledNode[]; listed: UntitledNode[] } =>
  JSON.parse(readFileSync(new URL(`../fixtures/ios-27-2/${name}.json`, import.meta.url), 'utf8'));

const coverage = { native: 'complete', react: 'complete' } as const;
const withRefs = (nodes: UntitledNode[]) =>
  nodes.map((node) => ({ ...node, ref: `@e${node.index}` }));

function reading(nodes: UntitledNode[]): Screen {
  const screen = join(withRefs(nodes), [], 'app', coverage, { hosts: [], complete: true });
  return { ...screen, coverage, captureCoverage: coverage };
}

// The ordinary reading as the core sees it, beside a complete React read without a view of interest.
export const untitledReading = (name: (typeof untitled)[number]): Screen =>
  reading(untitledScreen(name).listed);

// The same page with nothing in front of it.
export function pageBehind(name: (typeof untitled)[number]): Screen {
  const { listed } = untitledScreen(name);
  const front = new Set<number | undefined>();
  for (const node of listed)
    if (node.type.startsWith('Element(') || front.has(node.parentIndex)) front.add(node.index);
  const page = listed.filter((node) => !front.has(node.index));
  const place = new Map(page.map((node, index) => [node.index, index]));
  return reading(
    page.map(({ parentIndex, ...node }, index) => ({
      ...node,
      index,
      ...(parentIndex === undefined ? {} : { parentIndex: place.get(parentIndex)! }),
    })),
  );
}

// The reading of the whole tree that recovery asks for: every view answered the runner's own query for it.
export function untitledWhole(name: (typeof untitled)[number]): Screen {
  const { tree } = untitledScreen(name);
  return join(
    withRefs(tree),
    [],
    'app',
    coverage,
    { hosts: [], complete: true },
    {
      source: 'xcui-live',
      nodes: tree.map(({ type, label }) => ({
        status: 'observed',
        labelSource: ['Button', 'StaticText'].includes(type)
          ? 'direct'
          : label
            ? 'descendant'
            : 'none',
      })),
    },
  );
}
