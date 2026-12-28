import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parsePlan } from '../../../dist/qa/plan.js';
import { oversizedView, presenceMiss, targetEvidence } from '../../../dist/qa/resolve.js';
import { join } from '../../../dist/qa/screen.js';
import type { NativeNode, Screen } from '../../../dist/qa/screen.js';
import { renderReason } from '../../../dist/qa/untrusted.js';
import { walkBlock } from '../../../dist/qa/walker.js';
import type { WalkerDeps } from '../../../dist/qa/walker.js';

// AI-711: a card taller than its scroll area (a W2 card at the largest text size reported a 1406 pt
// frame) with its top on screen. Frames are those of an iPhone 17 Pro portrait capture.
type Rect = { x: number; y: number; width: number; height: number };
type ProjectedNode = Omit<NativeNode, 'ref' | 'index'>;
const ID = 'qa-tall-card';
const full: Rect = { x: 0, y: 0, width: 402, height: 874 };
const list: Rect = { x: 0, y: 116, width: 402, height: 758 };
const target = { phrase: ID, quoted: ID, exact: 'id' as const };

function capture(
  card: Rect,
  extra: Partial<ProjectedNode> = {},
  keyboard?: Rect,
  clip = list,
): Screen {
  const nodes: ProjectedNode[] = [
    { type: 'Application', rect: full, depth: 0 },
    { type: 'Window', rect: full, depth: 1, parentIndex: 0 },
    { type: 'ScrollView', rect: clip, depth: 2, parentIndex: 1 },
    { type: 'Other', rect: card, identifier: ID, depth: 3, parentIndex: 2, ...extra },
    ...(keyboard
      ? [
          { type: 'Window', rect: full, depth: 1, parentIndex: 0 },
          { type: 'Keyboard', rect: keyboard, depth: 2, parentIndex: 4 },
          { type: 'Key', rect: { ...keyboard, height: 40 }, label: 'q', depth: 3, parentIndex: 5 },
        ]
      : []),
  ];
  const screen = join(
    nodes.map((node, index) => ({ hittable: true, ...node, index, ref: `@${index}` })),
    [],
  );
  screen.coverage = { native: 'complete', react: 'complete' };
  screen.keyboardVisible = keyboard !== undefined;
  screen.nativeGeneration = 1;
  return screen;
}

const card = (y: number, height = 1406): Rect => ({ x: 16, y, width: 370, height });
const element = (screen: Screen) => screen.elements.find((e) => e.testID === ID)!;

test('a card taller than its scroll area with most of the area showing it passes a Wait', () => {
  const screen = capture(card(200));
  assert.equal(element(screen).offscreen, true, 'its centre lies below the screen');
  assert.equal(targetEvidence(target, screen), 'pass');
  assert.equal(targetEvidence({ phrase: ID, quoted: ID }, screen), 'pass');
  assert.equal(presenceMiss(target, screen), undefined);
});

test('a card taller than its scroll area that fills exactly half of it passes, and less fails', () => {
  // The scroll area ends at 874; 379 pt is half of its 758 pt.
  assert.equal(targetEvidence(target, capture(card(874 - 379))), 'pass');
  assert.equal(targetEvidence(target, capture(card(874 - 378))), 'fail');
});

test('a sliver of a card taller than its scroll area fails, and the reason says it is taller', () => {
  const screen = capture(card(800));
  assert.equal(targetEvidence(target, screen), 'fail');
  const view = oversizedView(element(screen));
  assert.equal(view?.short, 'vertical');
  assert.match(
    presenceMiss(target, screen)!.reason,
    /is taller than its visible area \(1406 pt against 758 pt\) and only 74 pt of it is in view/,
  );
});

test('a tall card whose shown part has its centre under the keyboard fails as covered', () => {
  const screen = capture(card(300), {}, { x: 0, y: 538, width: 402, height: 336 });
  assert.equal(oversizedView(element(screen))?.inView, true);
  assert.equal(targetEvidence(target, screen), 'fail');
  assert.match(presenceMiss(target, screen)!.reason, /has its shown part covered \(keyboard\)/);
  // A shorter keyboard leaves the shown part's centre (495) above its drag margin (652).
  const clear = capture(card(116, 2000), {}, { x: 0, y: 700, width: 402, height: 174 });
  assert.equal(element(clear).offscreen, true);
  assert.equal(targetEvidence(target, clear), 'pass');
});

test("a tall card whose shown part has its centre under the keyboard's bottom row fails as covered", () => {
  // A docked iPhone keyboard is reported down to y 816 and drawn to the screen's edge; the shown part's centre is 832.
  const keyboard = { x: 0, y: 583, width: 402, height: 233 };
  const strip = { x: 0, y: 790, width: 402, height: 84 };
  const covered = capture(card(790, 200), {}, keyboard, strip);
  assert.equal(targetEvidence(target, covered), 'fail');
  assert.match(presenceMiss(target, covered)!.reason, /has its shown part covered \(keyboard\)/);
  assert.equal(targetEvidence(target, capture(card(790, 200), {}, undefined, strip)), 'pass');
});

test('a card that fits its scroll area keeps the centre rule', () => {
  // Its centre (910) is below the screen although 114 pt of it shows.
  const screen = capture(card(760, 300));
  assert.equal(oversizedView(element(screen)), undefined);
  assert.equal(targetEvidence(target, screen), 'fail');
  assert.match(presenceMiss(target, screen)!.reason, /is offscreen/);
  assert.equal(targetEvidence(target, capture(card(500, 300))), 'pass');
});

test('a tall card wholly below its scroll area stays offscreen', () => {
  const screen = capture(card(900));
  assert.equal(oversizedView(element(screen)), undefined);
  assert.equal(targetEvidence(target, screen), 'fail');
  assert.match(presenceMiss(target, screen)!.reason, /is offscreen/);
});

test('a tall card whose horizontal centre is off screen stays offscreen', () => {
  const screen = capture({ x: 300, y: 200, width: 370, height: 1406 });
  assert.equal(oversizedView(element(screen))?.inView, false);
  assert.equal(targetEvidence(target, screen), 'fail');
  assert.match(presenceMiss(target, screen)!.reason, /is offscreen/);
});

test('a tall node Android reports not visible to the user is not counted present', () => {
  const screen = capture(card(200), { visibleToUser: false });
  assert.equal(oversizedView(element(screen)), undefined);
  assert.equal(targetEvidence(target, screen), 'fail');
});

test('a tall Android node reported visible to the user passes like an iOS one', () => {
  assert.equal(targetEvidence(target, capture(card(200), { visibleToUser: true })), 'pass');
});

function deps(screen: Screen): WalkerDeps {
  let clock = 0;
  const ok = async () => ({ ok: true, proven: false });
  return {
    captureScreen: async () => screen,
    press: ok,
    fill: ok,
    scroll: ok,
    back: ok,
    dialog: ok,
    screenshot: async (name) => name,
    now: () => (clock += 100),
    sleep: async (ms) => {
      clock += ms;
    },
    row: () => undefined,
    platform: 'ios',
  };
}
const block = (md: string) => {
  const parsed = parsePlan(md);
  assert.ok(parsed.blocks, JSON.stringify(parsed.refused));
  return parsed.blocks[0];
};
const plan = `1. Wait for "${ID}"\n`;

test('a walked Wait passes on a tall card whose top fills the scroll area', async () => {
  const outcome = await walkBlock(block(plan), deps(capture(card(200))));
  assert.equal(outcome.block.outcome, 'pass', JSON.stringify(outcome.failure));
});

test('a walked Wait on a sliver of a tall card fails naming it taller than its visible area', async () => {
  const outcome = await walkBlock(block(plan), deps(capture(card(800))));
  assert.equal(outcome.block.outcome, 'fail');
  const seen = renderReason(outcome.failure?.seen ?? '', (t) => t);
  assert.match(seen, /is taller than its visible area \(1406 pt against 758 pt\)/);
  assert.match(outcome.failure?.suggestion ?? '', /taller than its visible area/);
});

test('a walked Wait on a tall card covered by the keyboard names it on screen, not missing', async () => {
  const screen = capture(card(300), {}, { x: 0, y: 538, width: 402, height: 336 });
  const outcome = await walkBlock(block(plan), deps(screen));
  assert.equal(outcome.block.outcome, 'fail');
  assert.equal(outcome.failure?.subreason, 'present-but-unavailable');
  assert.match(outcome.failure?.suggestion ?? '', /was on screen/);
  assert.doesNotMatch(outcome.failure?.suggestion ?? '', /not on the last observed screen/);
});
