import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parseStep } from '../../../dist/qa/plan.js';
import { scrollUntilBand } from '../../../dist/qa/resolve.js';
import { join } from '../../../dist/qa/screen.js';
import type { NativeNode, Screen } from '../../../dist/qa/screen.js';

// On iOS Home, a list ending just past its childless toolbar produced a zero-height drag band.
const LIST_EDGE = 791.0000000000002;
// Measured between the same covers on the preceding successful Home scroll.
const BAND = { x: 0, y: 87.33333587646484, width: 402, height: 650.6666641235352 };
// A band with every span cut away keeps its origin and width.
const ERASED = { x: 0, y: 0, width: 402, height: 0 };

// The saved iOS 27.2 Test App Home capture.
const captured = JSON.parse(
  readFileSync(new URL('../../fixtures/ios-27-2/home-walk-tree.json', import.meta.url), 'utf8'),
).data;
const LIST = 8;
// The childless toolbar layer the size of the list.
const TOOLBAR = 114;

const until = () => {
  const step = parseStep('Scroll down until "Open Pager QA"');
  assert.ok(step && !('refuse' in step) && step.kind === 'scroll' && step.until);
  return step.until;
};
const tall = (node: NativeNode, height: number): NativeNode => ({
  ...node,
  rect: { ...node.rect!, height },
});
const listAtCapturedEdge = (node: NativeNode): NativeNode =>
  node.index === LIST ? tall(node, LIST_EDGE) : node;
const home = (
  change: (node: NativeNode) => NativeNode,
  react: Parameters<typeof join>[1] = [],
): Screen => ({
  ...join(
    captured.nodes.map((node: NativeNode) => change({ ...node, ref: `@e${node.index}` })),
    react,
    'app',
    { native: 'complete', react: 'complete' },
  ),
  nativeGeneration: captured.snapshotGeneration,
  keyboardVisible: captured.keyboardVisible,
});

test('a list edge a rounding error past the toolbar layer keeps the scroll-until band', () => {
  assert.deepEqual(scrollUntilBand(until(), home(listAtCapturedEdge)), BAND);
});

test('a toolbar layer one device pixel short of the list still cuts the band', () => {
  // The capture device draws 3 pixels per point.
  const short = (node: NativeNode): NativeNode =>
    node.index === TOOLBAR ? tall(node, 791 - 1 / 3) : listAtCapturedEdge(node);
  assert.deepEqual(scrollUntilBand(until(), home(short)), ERASED);
});

test('a toolbar React reports as pressable stays a cover at the captured edge', () => {
  // The full-window toolbar shares the captured identifier. Hint only the list-sized layer.
  const id = 'home-list-sized-toolbar';
  const onlyListToolbar = (node: NativeNode): NativeNode =>
    node.index === TOOLBAR ? { ...node, identifier: id } : listAtCapturedEdge(node);
  const pressable = home(onlyListToolbar, [
    { role: 'button', testID: id, capabilities: { press: true, fill: false } },
  ]);
  assert.deepEqual(scrollUntilBand(until(), pressable), ERASED);
});
