// The bug: a Tap went to a view React Native draws over the target, raised with a zIndex inside plain views or listed
// before a target with position static. Each cell of the recorded screen holds a blue target and a red view, and its
// verdict is read from the picture taken with it: which of the two shows at the target's centre.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { hiddenTextUnnamedButton } from '../../../dist/qa/hidden-text.js';
import { reactHitTest } from '../../../dist/qa/react-hit-test.js';
import { coverOwner } from '../../../dist/qa/resolve.js';
import {
  join,
  type ReactHostEvidence,
  type ReactHostObservation,
  type Screen,
} from '../../../dist/qa/screen.js';

type Frame = [x: number, y: number, width: number, height: number];
type Host = Pick<
  ReactHostObservation,
  'testID' | 'pointerEvents' | 'zIndex' | 'positionStatic' | 'ownLayer' | 'order'
> & { hostType: string; parent: number | null; rect?: Frame };

// The React evidence of one screen on an iPhone 17 simulator (iOS 27.2, React Native 0.85.3), touch facts only.
const recorded: Host[] = JSON.parse(
  readFileSync(new URL('../../fixtures/draw-order/ios-grid.json', import.meta.url), 'utf8'),
);

const evidence: ReactHostEvidence = {
  complete: true,
  hosts: recorded.map(({ hostType: _, parent: __, rect: ___, ...facts }) => ({
    role: null,
    roleSource: 'none',
    capabilities: {},
    ...facts,
  })),
  typography: {
    version: 1,
    complete: true,
    durationMs: 1,
    coordinateSpace: 'window-points',
    nodes: recorded.map(({ hostType, parent, rect }, hostIndex) => ({
      hostIndex,
      parentHostIndex: parent,
      rootIndex: 0,
      hostType,
      ...(rect ? { rect: { x: rect[0], y: rect[1], width: rect[2], height: rect[3] } } : {}),
      text: { kind: 'none' },
    })),
  },
};

const hitAt = reactHitTest(evidence, (rect) => rect);
const cell = (name: string) => {
  const target = recorded.findIndex((host) => host.testID === `cell-${name}`);
  assert.ok(target >= 0, name);
  const [x, y, width, height] = recorded[target].rect!;
  return { target, hit: hitAt(x + width / 2, y + height / 2) };
};

test('a view drawn over the target takes its touch', () => {
  const covered = [
    'plain',
    'twice',
    'painted',
    'named',
    'labelled',
    'static-holder',
    'contents',
    'elevated',
    'clear-shadow',
    'important',
    'static-target',
    'equal-after',
  ];
  for (const name of covered) {
    const { hit } = cell(name);
    assert.equal(typeof hit, 'number', name);
    // The red view is 60 points wide in every cell.
    assert.equal(recorded[hit as number].rect?.[2], 60, name);
  }
});

test('a view React Native draws under the target leaves it its touch', () => {
  const open = [
    'static-cover',
    'equal-before',
    'equal-inside',
    'higher',
    'zero',
    'kept',
    'kept-children',
    'faded',
    'clipped',
    'turned',
    'pressable',
    'responder',
    'native-id',
    'accessible',
    'box-only',
    'shadow',
    'isolated',
    'filtered',
  ];
  for (const name of open) {
    const { target, hit } = cell(name);
    assert.equal(hit, target, name);
  }
});

// The exact join() arguments of a read on the same simulator. A red banner that takes touches, but that accessibility
// does not offer, lies over a button just above the open keyboard, or over a card whose words are hidden.
function read(name: string, edit?: (hosts: ReactHostObservation[]) => void): Screen {
  const { joinArgs: a } = JSON.parse(
    readFileSync(new URL(`../../fixtures/draw-order/${name}.json`, import.meta.url), 'utf8'),
  );
  edit?.(a.reactHostEvidence.hosts);
  return {
    ...join(
      a.nodes,
      a.digest,
      a.front,
      a.coverage,
      a.reactHostEvidence,
      a.nativePresence,
      a.nativeAcquisition,
    ),
    captureCoverage: { native: a.nativeAcquisition, react: a.coverage.react },
  };
}

test('iOS names the banner drawn over a button, raised with a zIndex or over a static button', () => {
  for (const name of ['ios-raised-banner', 'ios-static-button']) {
    const screen = read(name);
    const cover = coverOwner(screen.elements.find((e) => e.testID === 'pay-now')!, screen);
    assert.ok('owner' in cover, `${name}: ${JSON.stringify(cover)}`);
    assert.equal(cover.owner.testID, 'offer-cover');
    assert.deepEqual(cover.frame, { x: 16, y: 529, width: 220, height: 40 });
  }
});

test('iOS finds a card by its hidden words only while no raised banner lies over it', () => {
  const words = { quoted: 'Alpha plan', phrase: 'Alpha plan' };
  assert.equal(hiddenTextUnnamedButton(words, read('ios-raised-banner-card')), undefined);
  // Without the zIndex the banner, listed first, is drawn under the card.
  const open = read('ios-raised-banner-card', (hosts) => {
    delete hosts.find((host) => host.testID === 'offer-cover')!.zIndex;
  });
  assert.equal(hiddenTextUnnamedButton(words, open)?.kind, 'button');
});
