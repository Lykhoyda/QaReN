import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parsePlan, parseStep } from '../../../dist/qa/plan.js';
import {
  centreCovered,
  clearanceBand,
  scrollTargetCovered,
  scrollUntilBand,
  scrollUntilEvidence,
} from '../../../dist/qa/resolve.js';
import type { CentreCoverageDiagnostic } from '../../../dist/qa/resolve.js';
import { join } from '../../../dist/qa/screen.js';
import type { NativeNode, Screen } from '../../../dist/qa/screen.js';
import { walkBlock } from '../../../dist/qa/walker.js';
import { scriptedJudge, walker } from './judgment-fixtures.ts';

// On iOS Home, a list ending just past its childless toolbar produced a zero-height drag band.
const LIST_EDGE = 791.0000000000002;
// Measured between the same covers on the preceding successful Home scroll.
const BAND = { x: 0, y: 87.33333587646484, width: 402, height: 650.6666641235352 };
// The list's own band before front-overlay trimming, bounded by the tab bar at y=791.
const LIST_BAND = { x: 0, y: 0, width: 402, height: 791 };
// A band with every span cut away keeps its origin and width.
const ERASED = { x: 0, y: 0, width: 402, height: 0 };

// The saved iOS 27.2 Test App Home capture.
const captured = JSON.parse(
  readFileSync(new URL('../../fixtures/ios-27-2/home-walk-tree.json', import.meta.url), 'utf8'),
).data;
const LIST = 8;
// The childless toolbar layer the size of the list.
const TOOLBAR = 114;
// An already on-screen button inside the Home list.
const ON_SCREEN_ID = 'home-qa-acceptance-btn';
const ON_SCREEN_LABEL = 'Open QA Acceptance Fixture';

const until = (label = 'Open Pager QA') => {
  const step = parseStep(`Scroll down until "${label}"`);
  assert.ok(step && !('refuse' in step) && step.kind === 'scroll' && step.until);
  return step.until;
};
const tapPlan = (label: string) => {
  const plan = parsePlan(`1. Tap "${label}"\n`);
  assert.ok('blocks' in plan);
  return plan.blocks[0];
};
const tall = (node: NativeNode, height: number): NativeNode => ({
  ...node,
  rect: { ...node.rect!, height },
});
const listAtCapturedEdge = (node: NativeNode): NativeNode =>
  node.index === LIST ? tall(node, LIST_EDGE) : node;
const shortToolbar = (node: NativeNode): NativeNode =>
  node.index === TOOLBAR ? tall(node, 791 - 1 / 3) : listAtCapturedEdge(node);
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
const pressableToolbarHome = (): Screen => {
  // The full-window toolbar shares the captured identifier. Hint only the list-sized layer.
  const id = 'home-list-sized-toolbar';
  const onlyListToolbar = (node: NativeNode): NativeNode =>
    node.index === TOOLBAR ? { ...node, identifier: id } : listAtCapturedEdge(node);
  return home(onlyListToolbar, [
    { role: 'button', testID: id, capabilities: { press: true, fill: false } },
  ]);
};
const onScreenButton = (screen: Screen) => {
  const button = screen.elements.find((element) => element.testID === ON_SCREEN_ID);
  assert.ok(button);
  return button;
};

test('a list edge a rounding error past the toolbar layer keeps the scroll-until band', () => {
  assert.deepEqual(scrollUntilBand(until(), home(listAtCapturedEdge)), BAND);
});

test('a toolbar layer one device pixel short of the list still cuts the band', () => {
  // The capture device draws 3 pixels per point.
  assert.deepEqual(scrollUntilBand(until(), home(shortToolbar)), ERASED);
});

test('a toolbar React reports as pressable stays a cover at the captured edge', () => {
  assert.deepEqual(scrollUntilBand(until(), pressableToolbarHome()), ERASED);
});

test('a list edge a rounding error past the toolbar keeps an on-screen target visible and its band usable', () => {
  const screen = home(listAtCapturedEdge);
  const button = onScreenButton(screen);
  assert.deepEqual(clearanceBand(button, screen), LIST_BAND);
  assert.equal(centreCovered(button, screen), false);
  assert.equal(scrollTargetCovered(button, screen), false);
  assert.equal(scrollUntilEvidence(until(ON_SCREEN_LABEL), screen), 'pass');
  assert.deepEqual(scrollUntilBand(until(ON_SCREEN_LABEL), screen), BAND);
});

test('Tap presses an uncovered on-screen target directly at the captured list edge', async () => {
  const screen = home(listAtCapturedEdge);
  const button = onScreenButton(screen);
  const w = walker(
    [screen, screen],
    scriptedJudge(() => {
      throw new Error('literal Tap must not call Jev');
    }),
  );
  const result = await walkBlock(tapPlan(ON_SCREEN_LABEL), w.deps);
  assert.equal(result.block.outcome, 'pass');
  assert.deepEqual(w.actions, [`press ${button.ref}`]);
});

test('a toolbar layer one device pixel short still covers an on-screen target for scroll-until and Tap', async () => {
  const screen = home(shortToolbar);
  const button = onScreenButton(screen);
  let diagnostic: Readonly<CentreCoverageDiagnostic> | undefined;
  assert.equal(
    centreCovered(button, screen, (facts) => {
      diagnostic = facts;
    }),
    true,
  );
  assert.equal(diagnostic?.branch, 'overlay');
  assert.equal(scrollUntilEvidence(until(ON_SCREEN_LABEL), screen), 'fail');
  // clearanceBand moved top to the short toolbar's bottom before front-overlay trimming erased the span.
  assert.deepEqual(scrollUntilBand(until(ON_SCREEN_LABEL), screen), {
    ...ERASED,
    y: 791 - 1 / 3,
  });

  const w = walker(
    [screen, screen],
    scriptedJudge(() => {
      throw new Error('covered Tap must not call Jev');
    }),
  );
  const result = await walkBlock(tapPlan(ON_SCREEN_LABEL), w.deps);
  assert.equal(result.block.outcome, 'fail');
  assert.equal(w.actions.includes(`press ${button.ref}`), false);
});

test('a pressable toolbar at the captured edge still covers an on-screen scroll-until target', () => {
  const screen = pressableToolbarHome();
  const button = onScreenButton(screen);
  assert.equal(scrollTargetCovered(button, screen), true);
  assert.equal(scrollUntilEvidence(until(ON_SCREEN_LABEL), screen), 'fail');
  assert.deepEqual(scrollUntilBand(until(ON_SCREEN_LABEL), screen), ERASED);
});
