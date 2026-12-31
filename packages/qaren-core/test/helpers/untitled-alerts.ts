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

// The ordinary reading as the core sees it, beside a complete React read without a view of interest.
export function untitledReading(name: (typeof untitled)[number]): Screen {
  const nodes = untitledScreen(name).listed.map((node) => ({ ...node, ref: `@e${node.index}` }));
  const coverage = { native: 'complete', react: 'complete' } as const;
  return { ...join(nodes, [], 'app', coverage, { hosts: [], complete: true }), coverage };
}
