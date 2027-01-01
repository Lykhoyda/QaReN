import '../../helpers/private-tmp.ts';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join as joinPath } from 'node:path';
import { test } from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { runDrawLine, type DrawLinePort, type DrawPixels } from '../../../dist/qa/draw.js';
import { DRAW_REPAIR, parseDrawStep, parsePlan } from '../../../dist/qa/plan.js';
import { readBlock, serializeBlock, storedFits, writeBlock } from '../../../dist/qa/blocks.js';
import { NativeCaptureError } from '../../../dist/qa/capture.js';
import { bindSurface } from '../../../dist/qa/resolve.js';
import { elementFrame, join } from '../../../dist/qa/screen.js';
import type {
  DigestEntry,
  NativeNode,
  ReactHostEvidence,
  Screen,
} from '../../../dist/qa/screen.js';
import { segmentCrosses, type Segment } from '../../../dist/domain/stroke-path.js';
import { blankCrop, drawPixelChange, type PixelCrop } from '../../../dist/qa/tap-pixels.js';
import { DRAW_DRAG_MS, drawCliArgs } from '../../../dist/handlers/device-interact.js';
import { replayBlock, runPlan, walkBlock } from '../../../dist/qa/walker.js';
import type { BlockStore, WalkerDeps } from '../../../dist/qa/walker.js';
import type { QaDispatchContext } from '../../../dist/domain/qa-dispatch.js';
import { RunInputs, withInputs } from '../../../dist/qa/inputs.js';
import { MASK, ObservedPrivacy } from '../../../dist/qa/privacy.js';
import { type BarRow, barReading, recordedBar, unheld } from './docked-bar-fixtures.ts';
import { inMock } from './judgment-fixtures.ts';
import { layout, reading, recorded } from './paint-cover-fixtures.ts';
import type { HostFact, Recorded, RowFact } from './paint-cover-fixtures.ts';

type Rect = { x: number; y: number; width: number; height: number };
type ProjectedNode = Omit<NativeNode, 'ref' | 'index'>;

const full: Rect = { x: 0, y: 0, width: 402, height: 874 };
const PAD: Rect = { x: 21, y: 335, width: 360, height: 198 };
const PROMPT: Rect = { x: 37, y: 500, width: 328, height: 21 };

function capture(
  children: ProjectedNode[],
  extra: Partial<Screen> = {},
  digest: DigestEntry[] = [],
): Screen {
  const nodes: ProjectedNode[] = [
    { type: 'Application', rect: full, depth: 0 },
    { type: 'Window', rect: full, depth: 1, parentIndex: 0 },
    ...children,
  ];
  const screen = join(
    nodes.map((node, index) => ({ hittable: true, ...node, index, ref: `@${index}` })),
    digest,
  );
  screen.coverage = { native: 'complete', react: 'complete' };
  screen.keyboardVisible = false;
  return Object.assign(screen, extra);
}

const node = (rect: Rect, extra: Partial<ProjectedNode> = {}): ProjectedNode => ({
  type: 'Other',
  rect,
  depth: 2,
  parentIndex: 1,
  ...extra,
});
// The Signature QA fixture: an accessible container around the WebView and a prompt drawn over it,
// both labelled "Sign here", siblings in the native tree.
const pad = (rect: Rect = PAD) => node(rect, { label: 'Sign here' });
const prompt = (extra: Partial<ProjectedNode> = {}) =>
  node(PROMPT, { label: 'Sign here', hittable: false, ...extra });
const continueButton = node(
  { x: 21, y: 600, width: 360, height: 44 },
  { type: 'Button', label: 'Continue' },
);
const signatureScreen = (extra: ProjectedNode[] = [], screen: Partial<Screen> = {}) =>
  capture([pad(), prompt(), continueButton, ...extra], screen);

// What iOS lists for the short read of a line while its keyboard is open, recorded on an iPhone 17 simulator, down to
// the app's root view: the keyboard is reported from y 583 to 816, with the globe and the microphone drawn below it.
type RecordedRow = [
  number | null,
  string,
  string | null,
  string | null,
  [number, number, number, number],
  boolean,
];
const recordedRead = (file: string, read: string): ProjectedNode[] =>
  JSON.parse(
    readFileSync(new URL(`../../fixtures/keyboard-cover/${file}`, import.meta.url), 'utf8'),
  )[read].map(
    ([parent, type, identifier, label, [x, y, width, height], hittable]: RecordedRow) => ({
      ...(parent === null ? {} : { parentIndex: parent }),
      type,
      ...(identifier ? { identifier } : {}),
      ...(label ? { label } : {}),
      rect: { x, y, width, height },
      hittable,
    }),
  );
const KEYBOARD_READ = recordedRead('ios-profile.json', 'wait').slice(0, 46);
const keyboardOver = (rect: Rect, rows = KEYBOARD_READ, over: ProjectedNode[] = []): Screen =>
  Object.assign(
    join(
      [
        ...rows,
        ...[pad(rect), ...over].map((node) => ({ ...node, parentIndex: rows.length - 1 })),
      ].map((node, index) => ({
        hittable: true,
        ...node,
        index,
        ref: `@${index}`,
      })),
      [],
    ),
    { coverage: { native: 'complete', react: 'complete' }, keyboardVisible: true },
  );

const target = (text = 'Sign "Sign here"') => {
  const step = parseDrawStep(text);
  assert.ok(step && 'kind' in step, text);
  return step;
};

function crop(ink = 0, value = 255): PixelCrop {
  const width = 100,
    height = 50;
  const rgb = new Uint8Array(width * height * 3).fill(value);
  rgb.fill(0, 0, ink * 3);
  return { x: 0, y: 0, width, height, imageWidth: 402, imageHeight: 874, scale: 1, rgb };
}

interface Fake {
  port: DrawLinePort;
  sent: Segment[];
  reads: () => number;
}

// reads[n] is the screen of the n-th capture (the binding read is 0); the last repeats.
function fake(
  screens: Screen[] | ((read: number) => Screen),
  options: {
    pixels?: DrawPixels[];
    send?: (n: number) => Awaited<ReturnType<DrawLinePort['send']>>;
    nextProves?: boolean;
    text?: string;
  } = {},
): Fake {
  const sent: Segment[] = [];
  let reads = 0;
  let shots = 0;
  const at = (read: number) =>
    typeof screens === 'function' ? screens(read) : screens[Math.min(read, screens.length - 1)]!;
  const step = target(options.text);
  const pixels = options.pixels ?? [{ kind: 'crop', crop: crop() }];
  return {
    sent,
    reads: () => reads,
    port: {
      platform: 'ios',
      style: step.style,
      target: step.target,
      nextProves: options.nextProves ?? false,
      pause: async () => undefined,
      capture: async () => {
        const read = reads++;
        return { screen: at(read), id: read };
      },
      send: async (_observation, segment) => {
        sent.push(segment);
        return options.send?.(sent.length) ?? { kind: 'sent' };
      },
      pixels: async () => pixels[Math.min(shots++, pixels.length - 1)]!,
    },
  };
}

const ink = (): DrawPixels[] => [
  { kind: 'crop', crop: crop() },
  { kind: 'crop', crop: crop(400) },
];

test('Sign binds the pad over its sibling prompt and draws QA inside it, proven by ink', async () => {
  const f = fake([signatureScreen()], { pixels: ink() });
  const result = await runDrawLine(f.port);
  assert.equal(result.kind, 'pass');
  assert.equal(result.kind === 'pass' && result.proof, 'ink');
  assert.equal(result.kind === 'pass' && result.surface.label, 'Sign here');
  assert.equal(result.kind === 'pass' && result.sent, 8);
  assert.equal(f.sent.length, 8);
  for (const s of f.sent) {
    for (const [x, y] of [
      [s.x1, s.y1],
      [s.x2, s.y2],
    ])
      assert.ok(
        x > PAD.x && x < PAD.x + PAD.width && y > PAD.y && y < PAD.y + PAD.height,
        JSON.stringify(s),
      );
    assert.equal(
      segmentCrosses(s, PROMPT),
      false,
      `stroke crosses the prompt: ${JSON.stringify(s)}`,
    );
  }
});

test('Draw on draws a four-stroke line', async () => {
  const f = fake([signatureScreen()], { pixels: ink(), text: 'Draw on "Sign here"' });
  const result = await runDrawLine(f.port);
  assert.equal(result.kind, 'pass');
  assert.equal(f.sent.length, 4);
});

test('a pad that shows no ink refuses DRAW_NOT_REGISTERED after one pass of strokes', async () => {
  const f = fake([signatureScreen()]);
  const result = await runDrawLine(f.port);
  assert.equal(result.kind, 'refuse');
  assert.equal(result.kind === 'refuse' && result.code, 'DRAW_NOT_REGISTERED');
  assert.equal(result.kind === 'refuse' && result.sent, 8);
  assert.equal(f.sent.length, 8);
});

test('a pad that moves mid-signature stops with surface-moved and sends nothing more', async () => {
  const moved = { ...PAD, y: PAD.y + 40 };
  // Read 0 binds; reads 1 and 2 precede strokes 1 and 2; read 3 sees the pad moved.
  const f = fake((read) =>
    read < 3 ? signatureScreen() : capture([pad(moved), prompt(), continueButton]),
  );
  const result = await runDrawLine(f.port);
  assert.equal(result.kind === 'refuse' && result.code, 'DRAW_SURFACE_CHANGED');
  assert.equal(result.kind === 'refuse' && result.subreason, 'surface-moved');
  assert.equal(result.kind === 'refuse' && result.sent, 2);
  assert.equal(f.sent.length, 2);
});

test('a view coming in front stops with front-changed', async () => {
  const f = fake((read) =>
    read < 2 ? signatureScreen() : signatureScreen([], { front: 'dialog' }),
  );
  const result = await runDrawLine(f.port);
  assert.equal(result.kind === 'refuse' && result.subreason, 'front-changed');
  assert.equal(f.sent.length, 1);
});

test('the keyboard rising over the remaining strokes stops with blocker-on-path', async () => {
  const keyboard = {
    keyboardVisible: true,
    keyboardFrame: { x: 0, y: 470, width: 402, height: 404 },
  };
  const f = fake((read) => (read < 4 ? signatureScreen() : signatureScreen([], keyboard)));
  const result = await runDrawLine(f.port);
  assert.equal(result.kind === 'refuse' && result.code, 'DRAW_SURFACE_CHANGED');
  assert.equal(result.kind === 'refuse' && result.subreason, 'blocker-on-path');
  assert.equal(f.sent.length, 3);
});

test('a same-label prompt moving onto the remaining strokes stops with blocker-on-path', async () => {
  // Each read is a fresh capture with new element objects, so the prompt is found again by its
  // label; its frame is not part of the pad's state, so only the blocker check sees it move.
  const moved = prompt({ rect: { ...PROMPT, y: 390 } });
  const f = fake((read) =>
    read < 3 ? signatureScreen() : capture([pad(), moved, continueButton]),
  );
  const result = await runDrawLine(f.port);
  assert.equal(result.kind === 'refuse' && result.code, 'DRAW_SURFACE_CHANGED');
  assert.equal(result.kind === 'refuse' && result.subreason, 'blocker-on-path');
  assert.equal(f.sent.length, 2);
});

test('a pad partly above the screen draws only in its visible part', async () => {
  const above = { x: 21, y: -300, width: 360, height: 600 };
  const f = fake([capture([pad(above)])], { pixels: ink() });
  const result = await runDrawLine(f.port);
  assert.equal(result.kind, 'pass', JSON.stringify(result.kind === 'refuse' && result.code));
  assert.equal(f.sent.length, 8);
  for (const s of f.sent)
    for (const y of [s.y1, s.y2]) assert.ok(y > 0 && y < 300, JSON.stringify(s));
});

test('a same-label prompt sliding partly out of a pad that shows no ink is no proof and stops the strokes', async () => {
  // Ink never appears. After stroke 2 the prompt slides right, out of the pad's frame and across the
  // A; it is the same prompt, so its move neither proves the strokes nor goes unchecked.
  const slid = prompt({ rect: { x: 200, y: 380, width: 328, height: 21 } });
  const f = fake((read) => (read < 3 ? signatureScreen() : capture([pad(), slid, continueButton])));
  const result = await runDrawLine(f.port);
  assert.equal(result.kind === 'refuse' && result.code, 'DRAW_SURFACE_CHANGED');
  assert.equal(result.kind === 'refuse' && result.subreason, 'blocker-on-path');
  assert.equal(f.sent.length, 2);
});

test('a pad in a scroll view draws only in the part the scroll view shows, and stops if that part loses the strokes', async () => {
  const inScroll = (viewport: Rect) =>
    capture([
      { type: 'ScrollView', rect: viewport, depth: 2, parentIndex: 1 },
      node(
        { x: 101, y: -140, width: 200, height: 500 },
        { label: 'Sign here', depth: 3, parentIndex: 2 },
      ),
    ]);
  const viewport = { x: 0, y: 20, width: 402, height: 150 };
  const f = fake([inScroll(viewport)], { pixels: ink() });
  const result = await runDrawLine(f.port);
  assert.equal(result.kind, 'pass', JSON.stringify(result.kind === 'refuse' && result.code));
  assert.equal(f.sent.length, 8);
  for (const s of f.sent)
    for (const y of [s.y1, s.y2]) assert.ok(y > 20 && y < 170, JSON.stringify(s));

  // The scroll view shrinks after stroke 2 while the pad's frame stays put.
  const g = fake((read) => inScroll(read < 3 ? viewport : { ...viewport, height: 60 }));
  const stopped = await runDrawLine(g.port);
  assert.equal(stopped.kind === 'refuse' && stopped.code, 'DRAW_SURFACE_CHANGED');
  assert.equal(stopped.kind === 'refuse' && stopped.subreason, 'surface-moved');
  assert.equal(g.sent.length, 2);
});

test('a scroll view clipping a still-bound pad is no proof, during the strokes or after the last one', async () => {
  // The pad's centre (y=110) stays inside the shrunk scroll view (y 20 to 130), so the pad still
  // binds; its hint at y 140 to 160 leaves the shown part, and so does part of the ink picture.
  const inScroll = (height: number) =>
    capture([
      { type: 'ScrollView', rect: { x: 0, y: 20, width: 402, height }, depth: 2, parentIndex: 1 },
      node(
        { x: 101, y: -140, width: 200, height: 500 },
        { label: 'Sign here', depth: 3, parentIndex: 2 },
      ),
      node(
        { x: 150, y: 140, width: 100, height: 20 },
        { type: 'StaticText', label: 'Draw here', hittable: false, depth: 4, parentIndex: 3 },
      ),
    ]);
  const during = fake((read) => inScroll(read < 3 ? 150 : 110), { pixels: ink() });
  const stopped = await runDrawLine(during.port);
  assert.equal(stopped.kind === 'refuse' && stopped.code, 'DRAW_SURFACE_CHANGED');
  assert.equal(stopped.kind === 'refuse' && stopped.subreason, 'surface-moved');
  assert.equal(during.sent.length, 2);

  // Read 9 follows the eighth stroke.
  const after = fake((read) => inScroll(read < 9 ? 150 : 110), { pixels: ink() });
  const late = await runDrawLine(after.port);
  assert.equal(late.kind === 'refuse' && late.code, 'DRAW_SURFACE_CHANGED');
  assert.equal(late.kind === 'refuse' && late.subreason, 'surface-moved');
  assert.equal(late.kind === 'refuse' && late.sent, 8);
});

test('a scroll view hiding only a hint of the pad is no proof while the strokes stay shown', async () => {
  // The scroll view's top edge moves from y=20 to y=30: the hint at y 24 to 28 leaves the shown
  // part, the ink box (about y 32 to 158) stays inside it, and no ink appears.
  const inScroll = (top: number) =>
    capture([
      {
        type: 'ScrollView',
        rect: { x: 0, y: top, width: 402, height: 170 - top },
        depth: 2,
        parentIndex: 1,
      },
      node(
        { x: 101, y: -140, width: 200, height: 500 },
        { label: 'Sign here', depth: 3, parentIndex: 2 },
      ),
      node(
        { x: 150, y: 24, width: 100, height: 4 },
        { type: 'StaticText', label: 'Draw here', hittable: false, depth: 4, parentIndex: 3 },
      ),
    ]);
  for (const from of [3, 9]) {
    const f = fake((read) => inScroll(read < from ? 20 : 30));
    const result = await runDrawLine(f.port);
    assert.equal(
      result.kind === 'refuse' && result.code,
      'DRAW_NOT_REGISTERED',
      `from read ${from}`,
    );
    assert.equal(f.sent.length, 8);
  }
});

test('a child the pad does not show is no proof; a shown one appearing late still is', async () => {
  // The pad (index 2) holds its own scroll view (index 3) over its top 60 points. A child mounting
  // inside that scroll view below its viewport, or one Android reports not visible to the user,
  // shows nothing; neither does a frame of no size. No ink appears in any run.
  const inner = { type: 'ScrollView', rect: { ...PAD, height: 60 }, depth: 3, parentIndex: 2 };
  const child = (rect: Rect, extra: Partial<ProjectedNode> = {}): ProjectedNode => ({
    type: 'StaticText',
    label: 'Signed',
    rect,
    hittable: false,
    depth: 4,
    parentIndex: 3,
    ...extra,
  });
  const screen = (late: ProjectedNode[]) =>
    capture([pad(), inner, ...late, prompt(), continueButton]);
  const unshown = {
    'below its own scroll view': child({ x: 60, y: 420, width: 120, height: 20 }),
    'reported not visible': child(
      { x: 60, y: 350, width: 120, height: 20 },
      { visibleToUser: false },
    ),
    'of no size': child({ x: 60, y: 350, width: 0, height: 0 }),
  };
  for (const [name, late] of Object.entries(unshown))
    for (const from of [3, 9]) {
      const f = fake((read) => screen(read < from ? [] : [late]));
      const result = await runDrawLine(f.port);
      assert.equal(
        result.kind === 'refuse' && result.code,
        'DRAW_NOT_REGISTERED',
        `${name}, read ${from}`,
      );
      assert.equal(f.sent.length, 8);
    }

  const shown = fake((read) =>
    screen(read < 9 ? [] : [child({ x: 60, y: 350, width: 120, height: 20 })]),
  );
  const result = await runDrawLine(shown.port);
  assert.equal(result.kind === 'pass' && result.proof, 'surface');
  assert.equal(shown.sent.length, 8);
});

test('a pad scroll view shrinking over a hint that stays mounted is no proof', async () => {
  // The pad's own scroll view shrinks from y 335-395 to y 335-360, hiding the hint at x 25-43,
  // y 370-385, which the runner then reports not hittable. The pad, the ink box and the pixels stay.
  const inner = (height: number): ProjectedNode => ({
    type: 'ScrollView',
    rect: { ...PAD, height },
    depth: 3,
    parentIndex: 2,
  });
  const hint = (hittable: boolean): ProjectedNode => ({
    type: 'StaticText',
    label: 'Draw here',
    rect: { x: 25, y: 370, width: 18, height: 15 },
    hittable,
    depth: 4,
    parentIndex: 3,
  });
  const screen = (shrunk: boolean) =>
    capture([pad(), inner(shrunk ? 25 : 60), hint(!shrunk), prompt(), continueButton]);
  for (const from of [3, 9]) {
    const f = fake((read) => screen(read >= from));
    const result = await runDrawLine(f.port);
    assert.equal(result.kind === 'refuse' && result.code, 'DRAW_NOT_REGISTERED', `read ${from}`);
    assert.equal(f.sent.length, 8);
  }
});

test('a visible hint gaining one point inside the ink picture is no ink, before stroke 1 or after the last', async () => {
  // The pad's own scroll view shows the top strip of a hint inside the ink picture, then grows by
  // one point. The fake screenshot crop rounds each edge as the real one does, at three pixels per
  // point as on an iOS simulator and at one as on Android, where the 302.4-unit ink box crops to
  // 302 pixels. The strip the hint gains is new dark rows across the picture: no ink.
  const screen = (top: number, bottom: number) =>
    capture([
      pad(),
      { type: 'ScrollView', rect: { ...PAD, height: bottom - PAD.y }, depth: 3, parentIndex: 2 },
      {
        type: 'StaticText',
        label: 'Draw here',
        rect: { x: 100, y: top, width: 100, height: 15 },
        hittable: false,
        depth: 4,
        parentIndex: 3,
      },
      prompt(),
      continueButton,
    ]);
  const picture = (box: Rect, scale: number, strip: boolean): DrawPixels => {
    const x = Math.round(box.x * scale),
      y = Math.round(box.y * scale);
    const width = Math.round((box.x + box.width) * scale) - x,
      height = Math.round((box.y + box.height) * scale) - y;
    const rgb = new Uint8Array(width * height * 3).fill(255);
    if (strip) rgb.fill(0, 0, width * scale * 3);
    const crop = { x, y, width, height, imageWidth: 402 * scale, imageHeight: 874 * scale, scale };
    return { kind: 'crop', crop: { ...crop, rgb } };
  };
  for (const { scale, top, bottom } of [
    { scale: 3, top: 400, bottom: 405 },
    { scale: 1, top: 373, bottom: 378 },
  ]) {
    for (const from of [1, 9]) {
      const f = fake((read) => screen(top, read < from ? bottom : bottom + 1));
      let shots = 0;
      f.port.pixels = async (box) => picture(box, scale, shots++ > 0);
      const result = await runDrawLine(f.port);
      const at = `scale ${scale}, read ${from}`;
      assert.equal(result.kind, 'refuse', `${at}: ${result.kind === 'pass' && result.proof}`);
      assert.equal(f.sent.length, 8, at);
    }
  }
});

test('a hint coming into view while a hidden copy mounts is no proof', async () => {
  // The pad's own scroll view grows from y 335-360 to y 335-395, showing the mounted hint at
  // x 25-43, y 370-385, outside the ink picture; a hidden copy of the hint mounts below it. One hint
  // more and one shown more cannot say which one is new, so the pictures decide, and they show none.
  const inner = (height: number): ProjectedNode => ({
    type: 'ScrollView',
    rect: { ...PAD, height },
    depth: 3,
    parentIndex: 2,
  });
  const hint = (y: number): ProjectedNode => ({
    type: 'StaticText',
    label: 'Draw here',
    rect: { x: 25, y, width: 18, height: 15 },
    hittable: false,
    depth: 4,
    parentIndex: 3,
  });
  const screen = (later: boolean) =>
    capture([
      pad(),
      inner(later ? 60 : 25),
      hint(370),
      ...(later ? [hint(420)] : []),
      prompt(),
      continueButton,
    ]);
  for (const from of [3, 9]) {
    const f = fake((read) => screen(read >= from));
    const result = await runDrawLine(f.port);
    assert.equal(result.kind === 'refuse' && result.code, 'DRAW_NOT_REGISTERED', `read ${from}`);
    assert.equal(f.sent.length, 8);
  }
});

test('a same-label sibling entering or leaving the pad is not the pad answering', async () => {
  // Leaving: the fixture's prompt slides down across the pad's bottom edge (y=533) and out.
  const out = prompt({ rect: { ...PROMPT, y: 540 } });
  const left = fake((read) =>
    read < 3 ? signatureScreen() : capture([pad(), out, continueButton]),
  );
  const a = await runDrawLine(left.port);
  assert.equal(a.kind === 'refuse' && a.code, 'DRAW_NOT_REGISTERED');
  assert.equal(left.sent.length, 8);

  // Entering: a second same-label label appears below the pad, then slides partly over its edge.
  const below = (y: number) =>
    node(
      { x: 37, y, width: 328, height: 21 },
      { type: 'StaticText', label: 'Sign here', hittable: false },
    );
  const entered = fake((read) =>
    read < 2 ? signatureScreen() : signatureScreen([below(read < 4 ? 545 : 525)]),
  );
  const b = await runDrawLine(entered.port);
  assert.equal(b.kind === 'refuse' && b.code, 'DRAW_NOT_REGISTERED');
  assert.equal(entered.sent.length, 8);
});

test('same-label text appearing outside the pad is not the pad answering', async () => {
  const heading = node(
    { x: 21, y: 100, width: 360, height: 30 },
    { type: 'StaticText', label: 'Sign here', hittable: false },
  );
  const f = fake((read) => (read < 3 ? signatureScreen() : signatureScreen([heading])));
  const result = await runDrawLine(f.port);
  assert.equal(result.kind === 'refuse' && result.code, 'DRAW_NOT_REGISTERED');
  assert.equal(f.sent.length, 8);
});

test('a prompt moving into the ink picture after the last stroke makes the pictures no proof', async () => {
  const moved = prompt({ rect: { ...PROMPT, y: 420 } });
  const f = fake(
    (read) => (read < 9 ? signatureScreen() : capture([pad(), moved, continueButton])),
    {
      pixels: ink(),
    },
  );
  const result = await runDrawLine(f.port);
  assert.equal(result.kind === 'refuse' && result.code, 'DRAW_PROOF_UNAVAILABLE');
  assert.equal(result.kind === 'refuse' && result.subreason, 'contents-moved');
  assert.equal(result.kind === 'refuse' && result.sent, 8);
});

// The screen reads `before` until the first proof picture, the one after the baseline, is taken,
// and `after` from then on; both proof pictures show ink.
function changesDuringPictures(before: Screen, after: Screen): Fake {
  let taken = false;
  const f = fake(() => (taken ? after : before));
  const pictures = ink();
  let shots = 0;
  f.port.pixels = async () => {
    if (shots === 1) taken = true;
    return pictures[Math.min(shots++, pictures.length - 1)]!;
  };
  return f;
}

test('a prompt moving into the ink picture while it is taken makes the pictures no proof', async () => {
  const moved = prompt({ rect: { ...PROMPT, y: 420 } });
  const f = changesDuringPictures(signatureScreen(), capture([pad(), moved, continueButton]));
  const result = await runDrawLine(f.port);
  assert.equal(result.kind === 'refuse' && result.code, 'DRAW_PROOF_UNAVAILABLE');
  assert.equal(result.kind === 'refuse' && result.subreason, 'contents-moved');
  assert.equal(result.kind === 'refuse' && result.sent, 8);
});

test('a scroll view clipping a still-bound pad while its ink pictures are taken is no proof', async () => {
  // The child-free pad's centre (y=110) stays inside the shrunk scroll view (y 20 to 130), so it
  // still binds, but the background below y=130 now fills part of the ink picture.
  const inScroll = (height: number) =>
    capture([
      { type: 'ScrollView', rect: { x: 0, y: 20, width: 402, height }, depth: 2, parentIndex: 1 },
      node(
        { x: 101, y: -140, width: 200, height: 500 },
        { label: 'Sign here', depth: 3, parentIndex: 2 },
      ),
    ]);
  const f = changesDuringPictures(inScroll(150), inScroll(110));
  const result = await runDrawLine(f.port);
  assert.equal(result.kind === 'refuse' && result.code, 'DRAW_SURFACE_CHANGED');
  assert.equal(result.kind === 'refuse' && result.subreason, 'surface-moved');
  assert.equal(f.sent.length, 8);
});

test('a Clear button the pad shows while its ink pictures are taken passes', async () => {
  // A child of the pad (index 2 in signatureScreen), so the pad itself answered.
  const clear = node(
    { x: 300, y: 345, width: 70, height: 40 },
    { type: 'Button', label: 'Clear', depth: 3, parentIndex: 2 },
  );
  const f = changesDuringPictures(signatureScreen(), signatureScreen([clear]));
  const result = await runDrawLine(f.port);
  assert.equal(result.kind, 'pass', JSON.stringify(result.kind === 'refuse' && result.code));
  assert.equal(result.kind === 'pass' && result.sent, 8);
});

test('a banner drawn over the pad while its ink pictures are taken is no proof', async () => {
  // Inside the pad's frame but a child of the window: it may be all the pictures show.
  const banner = node(
    { x: 41, y: 400, width: 320, height: 40 },
    { type: 'StaticText', label: 'Saved', hittable: false },
  );
  const f = changesDuringPictures(signatureScreen(), signatureScreen([banner]));
  const result = await runDrawLine(f.port);
  assert.equal(result.kind === 'refuse' && result.code, 'DRAW_PROOF_UNAVAILABLE');
  assert.equal(result.kind === 'refuse' && result.subreason, 'contents-moved');
  assert.equal(result.kind === 'refuse' && result.sent, 8);
});

test('a Clear button appearing in the pad after the first ink stops sending and passes', async () => {
  const clear = node(
    { x: 300, y: 345, width: 70, height: 40 },
    { type: 'Button', label: 'Clear', depth: 3 },
  );
  const f = fake((read) => (read < 2 ? signatureScreen() : signatureScreen([clear])));
  const result = await runDrawLine(f.port);
  assert.equal(result.kind === 'pass' && result.proof, 'surface');
  assert.equal(result.kind === 'pass' && result.sent, 1);
  assert.equal(f.sent.length, 1);
});

test('a Clear button inside the pad is never crossed', async () => {
  const clear = node(
    { x: 300, y: 345, width: 70, height: 40 },
    { type: 'Button', label: 'Clear', depth: 3 },
  );
  const f = fake([signatureScreen([clear])], { pixels: ink() });
  const result = await runDrawLine(f.port);
  assert.equal(result.kind, 'pass');
  const padded = { x: 292, y: 337, width: 86, height: 56 };
  for (const s of f.sent) assert.equal(segmentCrosses(s, padded), false, JSON.stringify(s));
});

test('a pad whose own child repeats its label draws over that child, still clear of its prompt and Clear', async () => {
  // The live iOS capture of the in-frame Clear pad: the bordered container and its inner view, one
  // point inside the border, both carry the pad's label; Clear sits beside the inner view.
  const outer = node({ x: 20, y: 334, width: 362, height: 200 }, { label: 'Pad' });
  const inner = node(PAD, { label: 'Pad', depth: 3, parentIndex: 2 });
  const clear = node(
    { x: 300, y: 345, width: 70, height: 40 },
    { type: 'Button', label: 'Clear', depth: 3, parentIndex: 2 },
  );
  const f = fake([capture([outer, inner, clear])], {
    pixels: ink(),
    text: 'Draw on "Pad"',
  });
  const result = await runDrawLine(f.port);
  assert.equal(result.kind, 'pass', JSON.stringify(result.kind === 'refuse' && result.code));
  assert.equal(result.kind === 'pass' && result.sent, 4);
  const padded = { x: 292, y: 337, width: 86, height: 56 };
  for (const s of f.sent) assert.equal(segmentCrosses(s, padded), false, JSON.stringify(s));

  const across = node({ x: 37, y: 420, width: 328, height: 21 }, { label: 'Pad', hittable: false });
  const g = fake([capture([outer, inner, across])], {
    pixels: ink(),
    text: 'Draw on "Pad"',
  });
  const prompted = await runDrawLine(g.port);
  assert.equal(prompted.kind, 'pass');
  const around = { x: 29, y: 412, width: 344, height: 37 };
  for (const s of g.sent) assert.equal(segmentCrosses(s, around), false, JSON.stringify(s));
});

test('a pad that changes while drawn passes as a surface change', async () => {
  const added = node(
    { x: 60, y: 360, width: 120, height: 20 },
    { type: 'StaticText', label: 'Signature added', depth: 3 },
  );
  const f = fake((read) => (read < 9 ? signatureScreen() : signatureScreen([added])));
  const result = await runDrawLine(f.port);
  assert.equal(result.kind === 'pass' && result.proof, 'surface');
  assert.equal(f.sent.length, 8);
});

test('a pad still settling before the first stroke is never proof: its start is taken again and ink decides', async () => {
  const counter = node(
    { x: 60, y: 360, width: 120, height: 20 },
    { type: 'StaticText', label: '0 / 1', depth: 3 },
  );
  // Read 0 binds; the pad's contents change on read 1, before stroke 1, and then hold. The
  // counter also changes the picture: the first baseline is blank, the retaken one shows it.
  const settling = (read: number) => (read < 1 ? signatureScreen() : signatureScreen([counter]));
  const settled = fake(settling, {
    pixels: [
      { kind: 'crop', crop: crop() },
      { kind: 'crop', crop: crop(300) },
      { kind: 'crop', crop: crop(900) },
    ],
  });
  const result = await runDrawLine(settled.port);
  assert.equal(result.kind === 'pass' && result.proof, 'ink');
  assert.equal(settled.sent.length, 8);

  const noInk = fake(settling, {
    pixels: [
      { kind: 'crop', crop: crop() },
      { kind: 'crop', crop: crop(300) },
    ],
  });
  const unregistered = await runDrawLine(noInk.port);
  assert.equal(unregistered.kind === 'refuse' && unregistered.code, 'DRAW_NOT_REGISTERED');
  assert.equal(noInk.sent.length, 8);

  // A hint already mounted inside the ink picture comes into view before stroke 1, when the pad's
  // own scroll view grows: its contents keep their counts, yet the picture changes, so the baseline
  // is taken again and the hint is not ink.
  const revealing = (read: number) =>
    capture([
      pad(),
      {
        type: 'ScrollView',
        rect: { ...PAD, height: read < 1 ? 25 : 198 },
        depth: 3,
        parentIndex: 2,
      },
      {
        type: 'StaticText',
        label: 'Draw here',
        rect: { x: 100, y: 400, width: 100, height: 15 },
        hittable: false,
        depth: 4,
        parentIndex: 3,
      },
      prompt(),
      continueButton,
    ]);
  const revealed = fake(revealing, { pixels: ink() });
  const hint = await runDrawLine(revealed.port);
  assert.equal(hint.kind === 'refuse' && hint.code, 'DRAW_NOT_REGISTERED');
  assert.equal(revealed.sent.length, 8);
});

test('a pad that keeps changing before the first stroke refuses DRAW_PROOF_UNAVAILABLE without sending', async () => {
  const counter = (read: number) =>
    node(
      { x: 60, y: 360, width: 120, height: 20 },
      { type: 'StaticText', label: `${read} s`, depth: 3 },
    );
  const f = fake((read) => signatureScreen([counter(read)]));
  const result = await runDrawLine(f.port);
  assert.equal(result.kind === 'refuse' && result.code, 'DRAW_PROOF_UNAVAILABLE');
  assert.equal(result.kind === 'refuse' && result.sent, 0);
  assert.equal(f.sent.length, 0);
});

// Intent: the keyboard fix leaves every other change before the first stroke as it was. Only an iOS keyboard, or an app's bar
// on it, that comes into the picture makes the line plan its strokes again. A prompt that moves onto them stops the line
// with nothing sent, also above a keyboard that stays below the picture.
test('a prompt that moves onto the strokes before the first one stops the line with nothing sent', async () => {
  // From the bottom of the area to its middle.
  const places = [prompt(), prompt({ rect: { ...PROMPT, y: PAD.y + 90 } })];
  const page = places.map((at) => capture([pad(), at, continueButton]));
  const aboveKeys = places.map((at) => keyboardOver(PAD, KEYBOARD_READ, [at]));
  for (const [where, platform, screens] of [
    ['iOS', 'ios', page],
    ['iOS, above an open keyboard', 'ios', aboveKeys],
    ['Android', 'android', page],
  ] as const)
    for (const line of ['Sign', 'Draw on']) {
      const what = `${where}, ${line}`;
      // The start picture is taken again without ink, and a line that went on would find some.
      const f = fake([...screens], {
        text: `${line} "Sign here"`,
        pixels: [ink()[0]!, ...ink()],
      });
      f.port.platform = platform;
      const result = await runDrawLine(f.port);
      assert.equal(f.sent.length, 0, what);
      assert.equal(result.kind === 'refuse' && result.subreason, 'blocker-on-path', what);
    }
});

// Intent: the read between the pictures is for the iOS keyboard alone. Android reads the screen there only once they changed.
test('Android reads the screen at the pictures only when they changed', async () => {
  // One read binds the pad, one goes before each of the 8 strokes and one follows them.
  for (const [pixels, reads] of [
    [[{ kind: 'crop', crop: crop() }], 10],
    [ink(), 11],
  ] as const) {
    const f = fake([signatureScreen()], { pixels: [...pixels] });
    f.port.platform = 'android';
    await runDrawLine(f.port);
    assert.equal(f.reads(), reads);
  }
});

// The inline pad of check-20261218T200822Z and check-20261218T192144Z, as iOS 26.5 reported it: a
// bordered container, a wrapper one point inside its border, a corner Expand button, and the prompt's
// view with its text. iOS reports every one of them as Other, except the prompt's own text.
const INLINE: Rect = { x: 21, y: 421, width: 360, height: 134 };
const WRAPPER: Rect = { x: 22, y: 422, width: 358, height: 132 };
const EXPAND: Rect = { x: 30, y: 430, width: 32, height: 32 };
const INLINE_PROMPT: Rect = { x: 170.33, y: 526, width: 61.33, height: 20 };
const inlinePad = (wrapper: Partial<ProjectedNode> = {}, over: ProjectedNode[] = []) => [
  node(INLINE, { identifier: 'pad', label: 'Sign here' }),
  node(WRAPPER, { label: 'Sign here', depth: 3, parentIndex: 2, ...wrapper }),
  node(EXPAND, { identifier: 'expand', label: 'Expand', depth: 3, parentIndex: 2 }),
  node(INLINE_PROMPT, { label: 'Sign here', depth: 3, parentIndex: 2 }),
  node(INLINE_PROMPT, { type: 'StaticText', label: 'Sign here', depth: 4, parentIndex: 5 }),
  ...over,
];
const press = (testID: string, label: string): DigestEntry => ({
  role: 'button',
  testID,
  label,
  capabilities: { press: true, fill: false },
});
// A View with the button role and no testID: React reports each of its layers by label alone.
const roleLayers: DigestEntry[] = Array.from({ length: 3 }, () => ({
  role: 'button',
  label: 'Sign here',
  handlerless: true,
  capabilities: { press: false, fill: false },
}));
const padded = (r: Rect): Rect => ({
  x: r.x - 8,
  y: r.y - 8,
  width: r.width + 16,
  height: r.height + 16,
});

// Intent: Sign refused an inline signature pad whose wrapper fills it and is a control.
test('a pressable child that fills the pad takes the strokes, which still avoid Expand', async () => {
  const screen = capture(inlinePad({ identifier: 'wrapper' }), {}, [
    press('wrapper', 'Sign here'),
    press('expand', 'Expand'),
  ]);
  // Named by its testID, the pad has no same-label prompt over it: the prompt is a plain child.
  for (const [text, avoided] of [
    ['Sign "pad"', [EXPAND]],
    ['Sign "Sign here"', [EXPAND, INLINE_PROMPT]],
  ] as const) {
    const f = fake([screen], { pixels: ink(), text });
    const result = await runDrawLine(f.port);
    assert.equal(result.kind, 'pass', `${text}: ${JSON.stringify(result.kind)}`);
    assert.equal(f.sent.length, 8, text);
    for (const s of f.sent)
      for (const r of avoided)
        assert.equal(segmentCrosses(s, padded(r)), false, `${text}: ${JSON.stringify(s)}`);
  }
});

test('a control that leaves part of the pad free is still avoided, however large', async () => {
  const half: Rect = { ...WRAPPER, height: 70 };
  const f = fake(
    [
      capture(inlinePad({ identifier: 'half', label: 'Use a photo', rect: half }), {}, [
        press('half', 'Use a photo'),
      ]),
    ],
    { pixels: ink(), text: 'Sign "pad"' },
  );
  const result = await runDrawLine(f.port);
  assert.equal(result.kind, 'pass');
  assert.equal(f.sent.length, 8);
  for (const s of f.sent) assert.equal(segmentCrosses(s, half), false, JSON.stringify(s));
});

// Intent: Sign by label refused TARGET_AMBIGUOUS on that pad, as the plain prompt took the wrapper's
// button role from a React entry that names its element only by label.
test('a prompt that is a button only by a shared label is drawn around, not ambiguous', async () => {
  const f = fake([capture(inlinePad(), {}, [...roleLayers, press('expand', 'Expand')])], {
    pixels: ink(),
  });
  const result = await runDrawLine(f.port);
  assert.equal(result.kind, 'pass', JSON.stringify(result.kind === 'target' && result.reason));
  assert.equal(f.sent.length, 8);
  for (const s of f.sent)
    for (const r of [EXPAND, INLINE_PROMPT])
      assert.equal(segmentCrosses(s, padded(r)), false, JSON.stringify(s));

  // A press handler tied to the prompt by its own testID proves it a control.
  const own = inlinePad();
  own[3] = { ...own[3]!, identifier: 'start' };
  const pressable = bindSurface(
    capture(own, {}, [press('start', 'Sign here'), ...roleLayers]),
    target().target,
  );
  assert.equal('code' in pressable && pressable.code, 'TARGET_AMBIGUOUS');
});

// Intent: the refusal did not say which element blocked the pad.
test('DRAW_AREA_TOO_SMALL names the element that leaves no room, its kind, frame and reason', async () => {
  const refusal = async (screen: Screen) => {
    const f = fake([screen], { text: 'Sign "pad"' });
    const result = await runDrawLine(f.port);
    assert.equal(f.sent.length, 0);
    assert.equal(result.kind === 'refuse' && result.code, 'DRAW_AREA_TOO_SMALL');
    return result.kind === 'refuse' ? result.message : '';
  };
  const over = await refusal(
    capture(inlinePad({}, [node(full, { identifier: 'toast-host', label: 'Saved as draft' })])),
  );
  assert.match(
    over,
    /; blocked by other id=toast-host frame=0,0,402,874 native \(drawn after the area and over it\)$/,
  );
  // Two controls that only together leave no room are both named, the larger first.
  const left = node(
    { x: 22, y: 422, width: 190, height: 132 },
    { type: 'Button', depth: 3, parentIndex: 2 },
  );
  const right = node(
    { x: 212, y: 422, width: 168, height: 132 },
    { type: 'Button', depth: 3, parentIndex: 2 },
  );
  const both = await refusal(capture([node(INLINE, { identifier: 'pad' }), left, right]));
  assert.match(
    both,
    /; blocked by button no-id frame=22,422,190,132 native \(a control inside the area\); button no-id frame=212,422,168,132 native \(a control inside the area\)$/,
  );
});

// Intent: on iOS 27.2 Draw refused a plain pad on a page with a navigation bar, as iOS lists an empty native Toolbar over
// such a page after its content. Letting that Toolbar through alone sent strokes to whatever else lay over the pad, so
// React's layout must prove the rest. The draw-* pages are what a device QA run recorded with each layer open.
const STACK_PAD: Rect = { x: 16, y: 186, width: 370, height: 180 };
const pageOf = async (name: string, change?: (page: Recorded) => void) => {
  const page = recorded(name);
  change?.(page);
  // iOS listed these rows in an ordinary reading, so each had a label; the recording leaves labels out.
  // Counted from the end, so that a view keeps its label when a keyboard is listed before it.
  const labels = Object.fromEntries(
    page.rows.map((_, row) => [row, `recorded ${page.rows.length - row}`]),
  );
  return { screen: await reading(page, false, labels), react: layout(page) };
};
type Page = Awaited<ReturnType<typeof pageOf>>;
const hostOf = (page: Recorded, testID: string): number =>
  page.hosts.findIndex(([, , id]) => id === testID);
const later = (page: Recorded, host: HostFact) => page.hosts.push(host) - 1;
// The view that holds the page's content, over which each layer of these pages is drawn.
const contentOf = (page: Recorded): number => page.hosts[hostOf(page, 'draw-qa-ink')]![0]!;
// layouts[n] is what the n-th read of React's layout returns; the last repeats.
const drawOn = async (
  pages: Page | Page[],
  { text = 'Draw on "flat-pad"', layouts }: { text?: string; layouts?: unknown[] | null } = {},
) => {
  const all = [pages].flat();
  const f = fake(
    all.map(({ screen }) => screen),
    { pixels: ink(), text },
  );
  let layoutReads = 0;
  const answers = layouts ?? all.map(({ react }) => react);
  if (layouts !== null)
    f.port.layout = async () =>
      answers[Math.min(layoutReads++, answers.length - 1)] as ReactHostEvidence | undefined;
  const result = await runDrawLine(f.port);
  const refusal = result.kind === 'refuse' ? result : undefined;
  return {
    refused: refusal && [refusal.code, refusal.subreason, refusal.sent],
    message: refusal?.message ?? '',
    result: result.kind,
    proof: result.kind === 'pass' ? result.proof : undefined,
    sent: f.sent,
    reads: f.reads(),
    layoutReads,
  };
};
// The public report of the CLI picks its sentence by this start (PUBLISHED in report.rs).
const UNPROVEN_UNSENT = /^iOS lists an empty Toolbar over the whole page, .*; nothing was sent$/;
const strokesInside = (sent: Segment[], area: Rect): boolean =>
  sent.every(
    (s) =>
      [s.x1, s.x2].every((x) => x > area.x && x < area.x + area.width) &&
      [s.y1, s.y2].every((y) => y > area.y && y < area.y + area.height),
  );

// Both pages keep the menu page beneath, whose buttons lie at the pad's own place.
test('Draw and Sign draw under the empty Toolbar of a stack page, and through a view that lets touches pass', async () => {
  for (const [name, text, strokes, area] of [
    ['draw-plain', 'Draw on "flat-pad"', 4, { ...STACK_PAD, y: 132 }],
    ['draw-plain', 'Sign "flat-pad"', 8, { ...STACK_PAD, y: 132 }],
    ['draw-host', 'Draw on "flat-pad"', 4, STACK_PAD],
  ] as [string, string, number, Rect][]) {
    const { result, sent, message } = await drawOn(await pageOf(name), { text });
    assert.equal(result, 'pass', `${name}: ${message}`);
    assert.equal(sent.length, strokes, name);
    assert.ok(strokesInside(sent, area), JSON.stringify(sent));
  }
});

test('a view React draws over the pad takes no stroke and is named, whether iOS lists it before the pad or not at all', async () => {
  for (const [name, view] of [
    ['draw-cover', 'id=draw-qa-cover'],
    ['draw-dim', 'no-id'],
  ]) {
    const { refused, message, sent, layoutReads } = await drawOn(await pageOf(name!));
    assert.deepEqual(refused, ['DRAW_AREA_TOO_SMALL', undefined, 0], name);
    assert.equal(
      message.split('; blocked by ')[1],
      `view ${view} frame=0,116,402,758 (drawn over the area)`,
    );
    assert.equal(sent.length, 0);
    assert.equal(layoutReads, 1, 'a layer that was found is not looked for again');
  }
});

test('a run that withholds its screens names the view over the pad without its testID', async () => {
  const page = await pageOf('draw-cover');
  const privacy = new ObservedPrivacy();
  privacy.withholdScreens({ cause: 'run-policy', pictures: false });
  privacy.observe(page.screen);
  const { message } = await drawOn(page);
  assert.ok(message.includes(`; blocked by view id=${MASK} frame=0,116,402,758 `), message);
  assert.doesNotMatch(message, /draw-qa-cover/);
});

test('strokes stay on the half of the pad that a dim leaves free', async () => {
  const { result, sent, message } = await drawOn(await pageOf('draw-half'));
  assert.equal(result, 'pass', message);
  assert.equal(sent.length, 4);
  assert.ok(strokesInside(sent, { ...STACK_PAD, height: 90 }), JSON.stringify(sent));
});

test('a dim that opens after the first stroke stops the rest and is named', async () => {
  const before = await pageOf('draw-dim', (page) => {
    const dim = page.hosts.findIndex(
      ([parent, , id, , facts]) => parent === contentOf(page) && !id && facts.order === 4,
    );
    page.hosts[dim]![4].pointerEvents = 'none';
  });
  // The binding read and the read before stroke 1, then the dim.
  const { refused, message } = await drawOn([before, before, await pageOf('draw-dim')]);
  assert.deepEqual(refused, ['DRAW_SURFACE_CHANGED', 'blocker-on-path', 1]);
  assert.match(message, /; blocked by view no-id frame=0,116,402,758 \(drawn over the area\)$/);
});

// Each case changes one fact of a recorded page, since no recording has it.
test('a view iOS lists over the pad takes no stroke when React does not hold it, or holds it at another place', async () => {
  // A native animation moves a view on the screen and leaves React's layout as it was.
  for (const inReact of [undefined, [16, 500, 370, 180]] as const) {
    const { refused, message } = await drawOn(
      await pageOf('draw-plain', (page) => {
        const pad = page.rows.findIndex(([, , id]) => id === 'flat-pad');
        const [holder, , , frame] = page.rows[pad]!;
        page.rows.splice(pad, 0, [holder, 'Other', 'native-banner', frame]);
        if (inReact)
          later(page, [contentOf(page), 'RCTView', 'native-banner', [...inReact], { order: 3 }]);
      }),
    );
    assert.deepEqual(refused, ['DRAW_AREA_TOO_SMALL', undefined, 0], String(inReact));
    assert.match(message, /; blocked by other id=native-banner frame=16,132,370,180 native \(/);
  }
});

test("the pad's own canvas is no view over it, nor is one its scroll view cuts off below the pad", async () => {
  const views: [string, (page: Recorded) => void][] = [
    [
      'its canvas',
      (page) => {
        const pad = hostOf(page, 'flat-pad');
        later(page, [pad, 'RCTView', null, page.hosts[pad]![3], { ownLayer: true, order: 0 }]);
      },
    ],
    [
      'a scrolled view',
      (page) => {
        const content = contentOf(page);
        const list = later(page, [
          content,
          'RCTScrollView',
          null,
          [0, 400, 402, 200],
          { order: 3 },
        ]);
        later(page, [list, 'RCTView', null, [0, 116, 402, 484], { order: 0 }]);
      },
    ],
  ];
  for (const [what, add] of views) {
    const { result, sent, message } = await drawOn(await pageOf('draw-plain', add));
    assert.equal(result, 'pass', `${what}: ${message}`);
    assert.equal(sent.length, 4, what);
  }
});

test('a window over the whole app stops the drawing unless all it holds lets touches pass', async () => {
  // React Native gives no place for what such a window holds, so a view elsewhere in the layout may lie over the pad.
  const withWindow = (facts: HostFact[4]) =>
    pageOf('draw-plain', (page) => {
      const window = later(page, [0, 'RNSFullWindowOverlay', null, [0, 0, 402, 874], { order: 2 }]);
      later(page, [window, 'RCTView', null, [0, 700, 402, 60], { order: 0, ...facts }]);
    });
  assert.equal((await drawOn(await withWindow({ pointerEvents: 'box-none' }))).result, 'pass');
  const { refused, sent } = await drawOn(await withWindow({}));
  assert.deepEqual(refused, ['DRAW_AREA_TOO_SMALL', 'cover-unproven', 0]);
  assert.equal(sent.length, 0);
});

test('a sheet at half height stops the drawing under it, as React lays it out elsewhere', async () => {
  const pageUnder = (page: Recorded): HostFact => page.hosts[18]!;
  const sheet = (page: Recorded): HostFact => page.hosts[19]!;
  for (const sheetFirst of [false, true]) {
    const { refused, sent } = await drawOn(
      await pageOf('half-sheet', (page) => {
        assert.equal(sheet(page)[1], 'RNSModalScreen');
        // iOS shows a sheet over the page wherever React holds it.
        if (sheetFirst) [pageUnder(page)[4].order, sheet(page)[4].order] = [1, 0];
        page.rows.push([2, 'Other', 't-behind', page.hosts[hostOf(page, 't-behind')]![3]!]);
        page.rows.push([2, 'Toolbar', null, page.app]);
      }),
      { text: 'Draw on "t-behind"' },
    );
    assert.deepEqual(refused, ['DRAW_AREA_TOO_SMALL', 'cover-unproven', 0], String(sheetFirst));
    assert.equal(sent.length, 0);
  }
});

test('a layout that came late or incomplete is read once more with a new reading of the screen', async () => {
  const page = await pageOf('draw-plain');
  const cut = { ...page.react, complete: false };
  const once = await drawOn(page, { layouts: [undefined, page.react, cut, page.react] });
  assert.equal(once.result, 'pass', once.message);
  assert.equal(once.sent.length, 4);
  const always = await drawOn(page);
  assert.deepEqual([once.reads, once.layoutReads], [always.reads + 2, always.layoutReads + 2]);

  const twice = await drawOn(page, { layouts: [cut, undefined, page.react] });
  assert.deepEqual(twice.refused, ['DRAW_PROOF_UNAVAILABLE', 'layout-unread', 0]);
  assert.match(twice.message, UNPROVEN_UNSENT);
  assert.equal(twice.layoutReads, 2);
  const between = await drawOn(page, { layouts: [page.react, page.react, undefined, undefined] });
  assert.deepEqual(between.refused, ['DRAW_PROOF_UNAVAILABLE', 'layout-unread', 1]);
  assert.match(between.message, /; 1 of 4 strokes sent, nothing more$/);
});

test('a pad React cannot prove free gets no stroke, and the reason says so', async () => {
  const half = (change: (page: Recorded, dim: HostFact) => void) => (page: Recorded) =>
    change(page, page.hosts.at(-1)!);
  const cases: [string, string, (page: Recorded) => void, string?][] = [
    [
      'a testID used twice',
      'draw-plain',
      (page) =>
        later(page, [contentOf(page), 'RCTView', 'flat-pad', [0, 400, 402, 60], { order: 3 }]),
    ],
    [
      'no testID, and a frame shared with its wrapper',
      'draw-plain',
      (page) => {
        page.hosts[hostOf(page, 'flat-pad')]![2] = null;
        page.rows[10]![2] = null;
      },
      'Draw on "recorded 4"',
    ],
    [
      'another place in React than on iOS',
      'draw-plain',
      (page) => (page.hosts[hostOf(page, 'flat-pad')]![3] = [16, 172, 370, 180]),
    ],
    ['two React roots', 'draw-plain', (page) => later(page, [null, 'RCTView', null, page.app, {}])],
    ['a dim without a drawing order', 'draw-half', half((_, dim) => delete dim[4].order)],
    ['a dim without a frame', 'draw-half', half((_, dim) => (dim[3] = null))],
  ];
  for (const [what, name, change, text] of cases) {
    const { refused, message, sent } = await drawOn(await pageOf(name, change), { text });
    assert.deepEqual(refused, ['DRAW_AREA_TOO_SMALL', 'cover-unproven', 0], what);
    assert.match(message, UNPROVEN_UNSENT, what);
    assert.equal(sent.length, 0, what);
  }
  // An installed release build has no layout to read.
  const installed = await drawOn(await pageOf('draw-plain'), { layouts: null });
  assert.deepEqual(installed.refused, ['DRAW_AREA_TOO_SMALL', 'cover-unproven', 0]);
});

test('a control over the whole pad is named alone when the layout cannot be read', async () => {
  const { refused, message } = await drawOn(
    await pageOf('draw-plain', (page) => {
      page.rows.push([3, 'Button', 'banner', [0, 116, 402, 758]]);
    }),
    { layouts: null },
  );
  assert.deepEqual(refused, ['DRAW_AREA_TOO_SMALL', undefined, 0]);
  assert.match(
    message,
    /; blocked by button id=banner frame=0,116,402,758 native \(a control overlapping the area\)$/,
  );
});

test('a pad that stops being provable between strokes says how many were sent', async () => {
  const page = await pageOf('draw-plain');
  const twin = await pageOf('draw-plain', (changed) => {
    changed.hosts[hostOf(changed, 'draw-qa-modal')]![2] = 'flat-pad';
  });
  const { refused, message } = await drawOn(page, {
    layouts: [page.react, page.react, twin.react],
  });
  assert.deepEqual(refused, ['DRAW_SURFACE_CHANGED', 'cover-unproven', 1]);
  assert.match(message, /; 1 of 4 strokes sent, nothing more$/);
});

test('a Toolbar with a button over the pad, or over a part of it only, keeps the strokes off', async () => {
  const toolbarOf = (page: Recorded) => page.rows.findIndex(([, type]) => type === 'Toolbar');
  const filled = await drawOn(
    await pageOf('draw-plain', (page) => {
      page.rows.push([toolbarOf(page), 'Button', null, [300, 200, 60, 32]]);
    }),
  );
  assert.deepEqual(filled.refused, ['DRAW_AREA_TOO_SMALL', undefined, 0]);
  assert.match(filled.message, /; blocked by other no-id frame=0,0,402,874 native \(drawn after/);

  const bar: Rect = { x: 0, y: 132, width: 200, height: 180 };
  const part = await drawOn(
    await pageOf('draw-plain', (page) => {
      page.rows[toolbarOf(page)]![3] = [bar.x, bar.y, bar.width, bar.height];
    }),
  );
  assert.equal(part.result, 'pass', part.message);
  assert.equal(part.layoutReads, 0, 'no other page pays for a read of the layout');
  for (const s of part.sent) assert.equal(segmentCrosses(s, bar), false, JSON.stringify(s));
});

test('the keyboard over the pad refuses DRAW_AREA_TOO_SMALL with the keyboard subreason', async () => {
  const f = fake([
    signatureScreen([], {
      keyboardVisible: true,
      keyboardFrame: { x: 0, y: 400, width: 402, height: 474 },
    }),
  ]);
  const result = await runDrawLine(f.port);
  assert.equal(result.kind === 'refuse' && result.code, 'DRAW_AREA_TOO_SMALL');
  assert.equal(result.kind === 'refuse' && result.subreason, 'keyboard');
  assert.equal(f.sent.length, 0);
});

// The keyboard keeps a reason of its own beside another blocker: closing it is a step the plan can take, whatever else
// covers the pad.
test('a pad blocked by the keyboard and something else says so in its subreason, and one without a keyboard does not', async () => {
  const banner = node(full, { identifier: 'Toolbar' });
  for (const [open, named, subreason] of [
    [
      { keyboardVisible: true, keyboardFrame: { x: 0, y: 400, width: 402, height: 474 } },
      /; blocked by other id=Toolbar frame=0,0,402,874 native \(drawn after the area and over it\); the keyboard$/,
      'keyboard-and-others',
    ],
    [{}, /; blocked by other id=Toolbar [^;]*$/, undefined],
  ] as const) {
    const f = fake([signatureScreen([banner], open)]);
    const result = await runDrawLine(f.port);
    assert.equal(result.kind === 'refuse' && result.code, 'DRAW_AREA_TOO_SMALL');
    assert.match(result.kind === 'refuse' ? result.message : '', named);
    assert.equal(result.kind === 'refuse' ? result.subreason : 'no refusal', subreason);
    assert.equal(f.sent.length, 0);
  }
});

// The recorded page with its pad at [area] on the phone of [keys], whose first row is that phone's application; the page
// is laid out at its size. The rows after that one are a recorded keyboard, listed before the page as iOS does.
const underKeys = (
  area: Recorded['app'],
  keys: ProjectedNode[],
  change?: (page: Recorded, pad: number) => void,
) =>
  pageOf('draw-plain', (page) => {
    const { width, height } = keys[0]!.rect!;
    const [, , wide, high] = page.app;
    for (const { 3: frame } of [...page.rows, ...page.hosts]) {
      if (!frame) continue;
      if (frame[2] >= 370) frame[2] -= wide - width;
      if (frame[3] >= 758) frame[3] -= high - height;
    }
    const pad = page.rows.findIndex(([, , id]) => id === 'flat-pad');
    page.rows[pad]![3] = area;
    page.hosts[hostOf(page, 'flat-pad')]![3] = area;
    change?.(page, pad);
    const [app, ...own] = page.rows;
    const listed = keys.slice(1).map(({ parentIndex, type, identifier, rect }): RowFact => {
      const { x, y, width, height } = rect!;
      return [parentIndex!, type!, identifier ?? null, [x, y, width, height]];
    });
    const moved = own.map(([at, ...row]): RowFact => [at ? at + listed.length : 0, ...row]);
    page.rows = [app!, ...listed, ...moved];
  });
const seRead = (read: string, rows: number) => recordedRead('iphone-se.json', read).slice(0, rows);
// iOS's views alone, up to the app's first one. On an iPhone SE the Passwords bar stands beside the views around the
// keyboard, and an app's bar in one view with the layer the keyboard is docked on.
const IPHONE_17_KEYS = KEYBOARD_READ.slice(0, 45);
const SE_LETTERS = seRead('letters', 10);
const SE_PASSWORDS = seRead('password', 15);
const SE_BAR = seRead('bar', 13);

const keyboardCases: [string, ProjectedNode[], Recorded['app'], Recorded['app']][] = [
  ['iPhone 17', IPHONE_17_KEYS, [16, 610, 370, 180], [16, 500, 370, 100]],
  ['iPhone SE, Passwords bar', SE_PASSWORDS, [40, 407, 295, 44], [40, 370, 295, 60]],
];

// The binding read and the read just before stroke one see the bare pad. Only the next read sees the keys.
async function openAfterStroke(area: Recorded['app'], keys: ProjectedNode[], text: string) {
  const before = await underKeys(area, keys.slice(0, 1));
  const opened = await drawOn([before, before, await underKeys(area, keys)], { text });
  assert.equal(opened.sent.length, 1);
  return opened;
}

// The pad must not get credit for a whole key or Passwords icon appearing inside its bounds.
for (const [phone, keys, area] of keyboardCases)
  for (const text of ['Draw on "flat-pad"', 'Sign "flat-pad"'])
    test(`${phone}: ${text} stops at a keyboard entry wholly inside the pad`, async () => {
      const opened = await openAfterStroke(area, keys, text);
      assert.deepEqual(opened.refused, ['DRAW_SURFACE_CHANGED', 'blocker-on-path', 1]);
      assert.equal(opened.message.split('; blocked by ')[1], 'the keyboard');
    });

// In a short reading iOS can replace the app's childless window with only the keyboard windows.
test('a full-screen pad cannot answer by losing the app window when the keyboard opens', async () => {
  const area: Recorded['app'] = [0, 0, 402, 874];
  const before = await underKeys(area, IPHONE_17_KEYS.slice(0, 1));
  const after = await underKeys(area, IPHONE_17_KEYS, (page) => {
    const window = page.rows.findIndex(([, type]) => type === 'Window');
    page.rows.splice(window, 1);
    for (const row of page.rows) if (row[0] !== null && row[0] > window) row[0]--;
  });
  const opened = await drawOn([before, before, after]);
  assert.equal(opened.sent.length, 1);
  assert.deepEqual(opened.refused, ['DRAW_SURFACE_CHANGED', 'blocker-on-path', 1], opened.proof);
  assert.equal(opened.message.split('; blocked by ')[1], 'the keyboard');
});

// iOS can list the keyboard directly under its window, with no view around it to identify its children.
const BARE_KEYBOARD: ProjectedNode[] = [
  ...IPHONE_17_KEYS.slice(0, 2),
  { ...IPHONE_17_KEYS.find((row) => row.type === 'Keyboard')!, parentIndex: 1 },
];
test('a key or button under the bare Keyboard stops the drawing as the keyboard alone', async () => {
  // The second drag crosses the f key, so its blocker name matters too.
  const key = IPHONE_17_KEYS.find((row) => row.label === 'f')!;
  for (const child of [key, { ...key, type: 'Button', identifier: 'undo' }]) {
    const keys = [...BARE_KEYBOARD, { ...child, parentIndex: 2 }];
    const opened = await openAfterStroke([21, 625, 360, 198], keys, 'Draw on "flat-pad"');
    assert.deepEqual(opened.refused, ['DRAW_SURFACE_CHANGED', 'blocker-on-path', 1]);
    assert.equal(opened.message.split('; blocked by ')[1], 'the keyboard');
  }
});

// The SE bar's text fits inside the pad. An Undo there belongs to the bar, not to the drawing.
test('a docked app bar cannot prove a stroke and keeps its own blocker name', async () => {
  const undo = SE_BAR.map((row) =>
    row.type === 'StaticText' ? { ...row, type: 'Button', identifier: 'undo' } : row,
  );
  for (const keys of [SE_BAR, undo]) {
    const opened = await openAfterStroke([16, 386, 343, 180], keys, 'Sign "flat-pad"');
    assert.deepEqual(opened.refused, ['DRAW_SURFACE_CHANGED', 'blocker-on-path', 1]);
    assert.match(opened.message, /the keyboard; other no-id frame=0,390,375,44 native/);
    if (keys === undo) assert.match(opened.message, /button id=undo/);
  }
});

const padWithControl = (area: Recorded['app'], keys: ProjectedNode[], id?: string) =>
  underKeys(area, keys, (page, pad) => {
    // Keep the page in its app window: a small button alone in another window is a dev overlay.
    page.rows[2]![0] = 1;
    if (!id) return;
    const frame: Recorded['app'] = [300, area[1] + 10, 70, 40];
    // Insert beside the pad, before it so pageOf keeps the pad's label unchanged.
    page.rows.splice(pad, 0, [page.rows[pad]![0], 'Button', id, frame]);
    later(page, [contentOf(page), 'RCTView', id, frame, { order: 3 }]);
  });
// The README permits a pad to answer after one stroke. Neither the opening keyboard nor an app's choice
// of an iOS layer name for its own view takes that answer away.
test('a new pad control in the app window still proves the stroke when the keyboard opens', async () => {
  const area: Recorded['app'] = [21, 625, 360, 198];
  const before = await padWithControl(area, IPHONE_17_KEYS.slice(0, 1));
  for (const id of ['clear', 'undo', 'inputView', 'SystemInputAssistantView']) {
    const after = await padWithControl(area, IPHONE_17_KEYS, id);
    assert.equal(after.screen.front, 'app', id);
    const opened = await drawOn([before, before, after], { text: 'Sign "flat-pad"' });
    assert.equal(opened.sent.length, 1, id);
    assert.equal(opened.proof, 'surface', id);
  }
});

// Without the shared parent, a bar looks like an app page ending where the keyboard begins.
test('text on a bar iOS does not identify as docked can still count as a pad response', async () => {
  const unheld = [
    ...SE_BAR.slice(0, 9),
    { ...SE_BAR[10], parentIndex: 0 },
    { ...SE_BAR[11], parentIndex: 9 },
    { ...SE_BAR[12], parentIndex: 0 },
  ];
  const opened = await openAfterStroke([16, 386, 343, 180], unheld, 'Sign "flat-pad"');
  assert.equal(opened.proof, 'surface');
});

// Keys inside the pad but below its free drawing space can change or disappear without ink.
test('off-path keyboard changes neither prove ink nor interrupt the remaining strokes', async () => {
  const area = { x: 20, y: 314, width: 362, height: 560 };
  const open = keyboardOver(area);
  const shifted = KEYBOARD_READ.map((row) =>
    row.type === 'Key' ? { ...row, label: row.label?.toUpperCase() } : row,
  );
  for (const after of [keyboardOver(area, shifted), capture([pad(area)])])
    for (const [text, count] of [
      ['Sign "Sign here"', 8],
      ['Draw on "Sign here"', 4],
    ] as const) {
      const f = fake([open, open, after], { text });
      const result = await runDrawLine(f.port);
      assert.equal(f.sent.length, count);
      assert.equal(result.kind === 'refuse' && result.code, 'DRAW_NOT_REGISTERED');
    }
});

// A key that arrives on the first read after the last stroke can also explain the changed pixels.
test('a late key in the ink picture invalidates picture proof without proving a pad reply', async () => {
  const area = { x: 21, y: 625, width: 360, height: 198 };
  const before = capture([pad(area)]);
  const after = keyboardOver(area);
  const f = fake((read) => (read <= 4 ? before : after), {
    text: 'Draw on "Sign here"',
    pixels: ink(),
  });
  const result = await runDrawLine(f.port);
  assert.equal(f.sent.length, 4);
  assert.equal(result.kind === 'refuse' && result.code, 'DRAW_PROOF_UNAVAILABLE');
  assert.equal(result.kind === 'refuse' && result.subreason, 'contents-moved');
});

// No whole key lies inside these pads. iOS draws the keyboard, its Passwords bar and an app's docked bar from above the
// frame it reports for the keyboard.
const LATE_EDGES: [string, ProjectedNode[], Recorded['app']][] = [
  ...keyboardCases.map(([phone, keys, , crossed]): (typeof LATE_EDGES)[number] => [
    phone,
    keys,
    crossed,
  ]),
  ['iPhone 17, only the strip above the reported frame', IPHONE_17_KEYS, [16, 480, 370, 100]],
  ["iPhone SE, only an app's docked bar", SE_BAR, [16, 330, 343, 80]],
  // The same strip, where no view iOS lists starts above the reported frame: none around the keyboard, or only views
  // that start with it.
  ['iPhone 17, only the strip above a bare Keyboard', BARE_KEYBOARD, [16, 480, 370, 100]],
  ['iPhone SE, only the strip, with no layer listed', SE_LETTERS.slice(0, 9), [16, 350, 343, 100]],
];
const STROKES = [
  ['Sign', 8],
  ['Draw on', 4],
] as const;
// One read binds the pad, one goes before each stroke, one follows the last stroke and one goes between the pictures.
const readsUntil = (strokes: number, arrival: 'before' | 'during') =>
  1 + strokes + (arrival === 'during' ? 1 : 0);

async function lateKeyboardIsNoInk(closed: Page, open: Page) {
  for (const [line, strokes] of STROKES)
    for (const arrival of ['before', 'during'] as const) {
      const which = `${line}, ${arrival} the pictures`;
      const pages = Array<Page>(readsUntil(strokes, arrival)).fill(closed);
      const late = await drawOn([...pages, open], { text: `${line} "flat-pad"` });
      assert.equal(late.proof, undefined, which);
      assert.deepEqual(late.refused, ['DRAW_PROOF_UNAVAILABLE', 'contents-moved', strokes], which);
      assert.match(late.message, /\bkeyboard\b/, which);
      assert.equal(late.sent.length, strokes, which);
    }
}

for (const [phone, keys, area] of LATE_EDGES)
  test(`${phone}: a keyboard over part of the pad after the last stroke is no ink`, async () =>
    lateKeyboardIsNoInk(await underKeys(area, keys.slice(0, 1)), await underKeys(area, keys)));

// The pictured part ends at y 442, so the hint leaves exactly the rectangle that iOS's layer, from y 434, then fills.
test('a hint that moves out of the picture does not hide the keyboard that takes its place', async () => {
  const withHint = (keys: ProjectedNode[], y: number) =>
    underKeys([16, 350, 343, 100], keys, (page, pad) => {
      const frame: Recorded['app'] = [16, y, 343, 8];
      page.rows.push([pad, 'Image', 'hint', frame]);
      later(page, [hostOf(page, 'flat-pad'), 'RCTImageView', 'hint', frame]);
    });
  await lateKeyboardIsNoInk(
    await withHint(SE_LETTERS.slice(0, 1), 434),
    await withHint(SE_LETTERS, 442),
  );
});

test('an unplaced keyboard after the last stroke is no ink', async () => {
  for (const read of ['open-right', 'open-left', 'tip'] as const)
    for (const [line, strokes] of STROKES)
      for (const arrival of ['before', 'during'] as const) {
        const which = `${read}: ${line}, ${arrival} the pictures`;
        const last = readsUntil(strokes, arrival);
        const f = fake((n) => landscape(n < last ? 'parked-right' : read), {
          text: `${line} "Lab pad"`,
          pixels: ink(),
        });
        const result = await runDrawLine(f.port);
        assert.equal(f.sent.length, strokes, which);
        assert.equal(result.kind === 'refuse' && result.subreason, 'contents-moved', which);
      }
});

test('a keyboard that opens after the last stroke takes no proof from a pad it does not cover or that answers', async () => {
  // iOS draws the recorded keyboard from y 566, where the first pad ends.
  const above: Recorded['app'] = [16, 466, 370, 100];
  const closed = await underKeys(above, IPHONE_17_KEYS.slice(0, 1));
  const open = await underKeys(above, IPHONE_17_KEYS);
  const over: Recorded['app'] = [16, 500, 370, 100];
  const unanswered = await padWithControl(over, IPHONE_17_KEYS.slice(0, 1));
  const answered = await padWithControl(over, IPHONE_17_KEYS, 'clear');
  for (const [line, strokes] of STROKES) {
    const text = `${line} "flat-pad"`;
    const before = (page: Page) => Array<Page>(readsUntil(strokes, 'before')).fill(page);
    const inked = await drawOn([...before(closed), open], { text });
    assert.equal(inked.proof, 'ink', `${line}: ${inked.message}`);
    const replied = await drawOn([...before(unanswered), answered], { text });
    assert.equal(replied.proof, 'surface', `${line}: ${replied.message}`);
    assert.deepEqual([inked.sent.length, replied.sent.length], [strokes, strokes]);
  }
});

// Intent: a keyboard that opens after the last stroke and closes again is no ink, whichever reads and pictures it falls
// on. Each read and each picture takes one tick. The keyboard is there from one tick to another, for both alike.
test('a keyboard that opens after the last stroke and closes again never makes a blank pad pass', async () => {
  const area = { x: 16, y: 500, width: 370, height: 100 };
  const [closed, open] = [capture([pad(area)]), keyboardOver(area)];
  for (const [line, strokes] of STROKES) {
    // The binding read, the start picture and a read before each stroke; then a read, and twice two pictures and a read.
    const drawn = 2 + strokes;
    const end = drawn + 7;
    for (let from = drawn; from < end; from++)
      for (let to = from + 1; to <= end; to++) {
        let tick = 0;
        const isOpen = () => {
          const now = tick++;
          return now >= from && now < to;
        };
        const f = fake([closed], { text: `${line} "Sign here"` });
        f.port.capture = async () => ({ screen: isOpen() ? open : closed, id: tick });
        f.port.pixels = async () => ({ kind: 'crop', crop: crop(isOpen() ? 400 : 0) });
        const result = await runDrawLine(f.port);
        assert.equal(result.kind, 'refuse', `${line}, open from ${from} to ${to}`);
        assert.equal(f.sent.length, strokes);
      }
  }
});

// An app's own bar on the open keyboard: `held` by a view iOS lists around both, `scrolling`, where iOS leaves that view
// out, or `leaf`, which is one view with a testID and nothing else listed.
const BARS = ['held', 'scrolling', 'leaf'] as const;
type Bar = (typeof BARS)[number];

function barRows(phone: 'iphone-17' | 'iphone-se', kind: Bar): BarRow[] {
  const { short } = recordedBar('tools', phone);
  if (kind === 'held') return short;
  const rows = unheld(short);
  if (kind === 'scrolling') return rows;
  const bar = rows.findIndex(([, , , label]) => label === 'Previous');
  const held = rows.filter(([on]) => on === bar).length;
  const [window, type, , , frame, hittable] = rows[bar]!;
  return [
    ...rows.slice(0, bar),
    [window, type, 'tools-bar', null, frame, hittable],
    ...rows
      .slice(bar + 1 + held)
      .map(([on, ...row]): BarRow => [on !== null && on > bar ? on - held : on, ...row]),
  ];
}

// A pad whose lower part such a bar takes once the keyboard is open.
async function padBehindBar(
  phone: 'iphone-17' | 'iphone-se',
  kind: Bar,
  shape: 'narrow' | 'short and wide' = 'narrow',
) {
  const rows = barRows(phone, kind);
  const keys = rows.findIndex(([, , id]) => id === 'inputView');
  const [, , , , [, layer, screen]] = rows[keys]!;
  const top = layer - 44;
  const root = rows.findIndex(([, , id]) => id === 'app-root');
  // The narrow one stands between the bar's Previous and Field 3 of 6, because iOS lists a word inside the area as the
  // area's own answer.
  const area =
    shape === 'narrow'
      ? { x: 76, y: top - 140, width: 72, height: 180 }
      : { x: 16, y: top - 44, width: screen - 32, height: 88 };
  const reading = (
    page: BarRow[],
    { x, y, width, height }: Rect = area,
    id: string | null = null,
  ) => {
    const onPage: BarRow = [page.length - 1, 'Other', id, 'Sign here', [x, y, width, height], true];
    return barReading({ ...recordedBar('tools', phone), short: [...page, onPage] }, 'short');
  };
  return {
    which: `${phone}, ${kind} bar, ${shape} pad`,
    top,
    area,
    opened: (at: Rect, id?: string) => reading(rows.slice(0, root + 1), at, id),
    open: await reading(rows.slice(0, root + 1)),
    closed: await reading([rows[0]!, rows[root]!]),
  };
}

// The white pad in `box`, with a bar of one colour from `bar.top` down and a dark line when it is inked.
function padPicture(box: Rect, bar?: { top: number; colour: number }, inked = false): DrawPixels {
  const [width, height] = [Math.round(box.width), Math.round(box.height)];
  const rgb = new Uint8Array(width * height * 3).fill(255);
  if (inked) rgb.fill(0, 10 * width * 3, 14 * width * 3);
  if (bar) rgb.fill(bar.colour, Math.round(bar.top - box.y) * width * 3);
  return { kind: 'crop', crop: { ...crop(), width, height, rgb } };
}

// Intent: an app's own bar on the open keyboard is no ink when it changes its colour after the strokes, or when it still
// slides in at the start while iOS already lists it in its final place. Ink above the bar still is ink.
test("an app's bar that changes its colour or still slides in is no ink, and ink above it is", async () => {
  for (const phone of ['iphone-17', 'iphone-se'] as const)
    for (const kind of BARS) {
      const { which, top, open } = await padBehindBar(phone, kind);
      for (const [line, strokes] of STROKES)
        for (const [does, atStart] of [
          ['changes its colour', { top, colour: 60 }],
          ['slides in', { top: top + 30, colour: 180 }],
        ] as const)
          for (const inked of [false, true]) {
            const what = `${which}: ${does}, ${line}, ${inked ? 'ink' : 'blank'}`;
            const f = fake([open], { text: `${line} "Sign here"` });
            let shots = 0;
            f.port.pixels = async (box) =>
              shots++ ? padPicture(box, { top, colour: 180 }, inked) : padPicture(box, atStart);
            const result = await runDrawLine(f.port);
            assert.equal(f.sent.length, strokes, what);
            if (inked) assert.equal(result.kind === 'pass' && result.proof, 'ink', what);
            else assert.equal(result.kind === 'refuse' && result.code, 'DRAW_NOT_REGISTERED', what);
          }
    }
});

// Intent: strokes stay clear of an app's own bar on the open keyboard. What is free of a short, wide pad is no higher than
// the strokes, so they would end on the bar if only the keyboard below it counted.
test("no stroke reaches an app's bar on the open keyboard", async () => {
  for (const phone of ['iphone-17', 'iphone-se'] as const)
    for (const kind of BARS) {
      const { which, top, open } = await padBehindBar(phone, kind, 'short and wide');
      for (const [line, strokes] of STROKES) {
        const f = fake([open], { text: `${line} "Sign here"`, pixels: ink() });
        await runDrawLine(f.port);
        assert.equal(f.sent.length, strokes, `${which}, ${line}`);
        const lowest = Math.max(...f.sent.flatMap((s) => [s.y1, s.y2]));
        assert.ok(lowest < top, `${which}, ${line}: lowest stroke ${lowest}, bar from ${top}`);
      }
    }
});

// Intent: an app's own bar that opens with the keyboard once the line has started is no ink, also while it still slides
// into the place iOS already lists. Seen on an iPhone SE with a plain bar that opened after the start picture, and with a
// scrolling bar that opened there and between the first two strokes. Ink above the bar still is ink.
test("an app's bar that opens with the keyboard after the line started is no ink", async () => {
  for (const phone of ['iphone-17', 'iphone-se'] as const)
    for (const kind of BARS) {
      const { which, top, open, closed } = await padBehindBar(phone, kind);
      const bar = { top, colour: 180 };
      for (const [line, strokes] of STROKES) {
        for (const inked of [false, true]) {
          const what = `${which}, ${line}, opens after the start picture, ${inked ? 'ink' : 'blank'}`;
          // Closed for the first read and picture, and still sliding in when the line takes its next picture.
          const f: Fake = fake((n) => (n ? open : closed), { text: `${line} "Sign here"` });
          f.port.pixels = async (box) => {
            if (f.reads() < 2) return padPicture(box);
            return f.sent.length
              ? padPicture(box, bar, inked)
              : padPicture(box, { top: top + 30, colour: 180 });
          };
          const result = await runDrawLine(f.port);
          assert.equal(f.sent.length, strokes, what);
          if (inked) assert.equal(result.kind === 'pass' && result.proof, 'ink', what);
          else assert.equal(result.kind === 'refuse' && result.code, 'DRAW_NOT_REGISTERED', what);
        }
        for (let sent = 1; sent <= strokes; sent++) {
          const what = `${which}, ${line}, opens after stroke ${sent}`;
          const f: Fake = fake(() => (f.sent.length < sent ? closed : open), {
            text: `${line} "Sign here"`,
          });
          f.port.pixels = async (box) => padPicture(box, f.sent.length < sent ? undefined : bar);
          const result = await runDrawLine(f.port);
          assert.equal(result.kind, 'refuse', what);
          assert.match(result.kind === 'refuse' ? result.message : '', /\bkeyboard\b/, what);
        }
      }
    }
});

// Intent (a bug this fixes): strokes planned again clear of a keyboard stay on the area the line bound. Another area that
// takes the same label, at the same place under another testID or at another place, never gets them.
test('an area that another with its label replaces as the keyboard opens gets no stroke', async () => {
  for (const phone of ['iphone-17', 'iphone-se'] as const) {
    const { open, closed, opened, area } = await padBehindBar(phone, 'held');
    for (const [which, other] of [
      ['under another testID', await opened(area, 'second-pad')],
      ['at another place', await opened({ ...area, y: area.y - 60 })],
    ] as const)
      for (const [line] of STROKES)
        // With the keyboard, or on the read after the strokes were planned again for it.
        for (const replacedAt of [1, 2]) {
          const what = `${phone}, ${line}, ${which}, from read ${replacedAt}`;
          const f = fake((n) => (n < replacedAt ? (n ? open : closed) : other), {
            text: `${line} "Sign here"`,
            pixels: ink(),
          });
          const result = await runDrawLine(f.port);
          assert.equal(f.sent.length, 0, what);
          assert.equal(result.kind === 'refuse' && result.subreason, 'surface-moved', what);
        }
  }
});

// Intent: real ink above the keyboard still passes. An app's page that ends where the keyboard starts has the frame of a
// bar that iOS gives no holder, but iOS lists it after the keyboard. The area can be that page, stand on it or lie over it
// with the same parent, and it can also stand on such a bar.
test('ink in an area on a page that ends where the keyboard starts still passes', async () => {
  for (const phone of ['iphone-17', 'iphone-se'] as const) {
    const bar = recordedBar('tools', phone);
    const rows = unheld(bar.short);
    const keys = rows.findIndex(([, , id]) => id === 'inputView');
    const layer = rows[keys]!;
    const [window, , , , [, top, width]] = layer;
    const withoutBar = rows.slice(
      0,
      rows.findIndex(([on, , , label]) => on === window && label === 'Previous'),
    );
    const at = withoutBar.length;
    const behind: BarRow[4] = [0, 100, width, top - 100];
    const view = (
      on: number,
      id: string | null,
      label: string | null,
      frame: BarRow[4],
    ): BarRow => [on, 'Other', id, label, frame, true];
    const over = (on: number) => view(on, null, 'Sign here', [16, 180, width - 32, 100]);
    const places: Record<string, BarRow[]> = {
      'is the page': [
        layer,
        view(window!, null, 'Sign here', behind),
        [at + 1, 'Image', 'hint', null, [20, 110, 40, 40], false],
      ],
      'stands on the page': [layer, view(window!, 'page', null, behind), over(at + 1)],
      'lies over the page': [
        layer,
        view(window!, 'page', null, behind),
        [at + 1, 'StaticText', null, 'Terms', [20, 110, 80, 20], false],
        over(window!),
      ],
      'stands on a bar': [view(window!, 'tools-bar', null, behind), over(at), layer],
    };
    for (const [place, listed] of Object.entries(places))
      for (const [line, strokes] of STROKES) {
        const screen = await barReading({ ...bar, short: [...withoutBar, ...listed] }, 'short');
        const f = fake([screen], { text: `${line} "Sign here"`, pixels: ink() });
        const result = await runDrawLine(f.port);
        const which = `${phone}, ${line}, the area ${place}`;
        assert.equal(result.kind === 'pass' && result.proof, 'ink', which);
        assert.equal(f.sent.length, strokes, which);
      }
  }
});

// Intent: real ink beside the keyboard still passes. Only an iPad has a keyboard narrower than its screen, and none is
// recorded, so this puts the recorded iPhone SE keyboard, alone or under an app's bar, at the right of an iPad's screen.
test('ink beside a keyboard that is narrower than the screen still passes', async () => {
  const ipad: BarRow[4] = [0, 0, 820, 1180];
  const area: BarRow[4] = [40, 800, 320, 240];
  const pad: BarRow = [0, 'Other', null, 'Sign here', area, true];
  const scrolling = barRows('iphone-se', 'scrolling');
  const keyboards = {
    'a keyboard': scrolling.filter(([, , id], i) => i < 9 || id === 'inputView'),
    'a keyboard with a held bar': barRows('iphone-se', 'held'),
    'a keyboard with a scrolling bar': scrolling,
  };
  for (const [which, rows] of Object.entries(keyboards)) {
    const last = rows.findIndex(([, , id]) => id === 'inputView');
    const moved = rows
      .slice(0, last + 1)
      .map(
        ([on, type, id, label, [x, y, width, height], hittable]): BarRow => [
          on,
          type,
          id,
          label,
          type === 'Application' || type === 'Window' ? ipad : [x + 400, y + 400, width, height],
          hittable,
        ],
      );
    const reading = (short: BarRow[]) =>
      barReading({ ...recordedBar('tools', 'iphone-se'), short }, 'short');
    const [open, closed] = [await reading([...moved, pad]), await reading([moved[0]!, pad])];
    for (const [line, strokes] of STROKES)
      for (const opens of ['before the line', 'after the last stroke'] as const) {
        const what = `${which} opens ${opens}, ${line}`;
        const f = fake((n) => (opens === 'before the line' || n > strokes ? open : closed), {
          text: `${line} "Sign here"`,
          pixels: ink(),
        });
        const result = await runDrawLine(f.port);
        assert.equal(result.kind === 'pass' && result.proof, 'ink', what);
        assert.equal(f.sent.length, strokes, what);
        const [x, y, width, height] = area;
        assert.ok(strokesInside(f.sent, { x, y, width, height }), what);
        // The keyboard starts at y 834, or its bar at 790.
        assert.ok(Math.max(...f.sent.flatMap((s) => [s.y1, s.y2])) > 834, what);
      }
  }
});

// The README promises the keyboard reason whenever the keyboard alone leaves no room, and a refusal that
// names other blockers separately, even on a stack page with many keyboard views.
test('the views iOS lists for its keyboard count as the keyboard, on a page whose layout React proves', async () => {
  for (const [phone, keys, area, crossed] of keyboardCases)
    for (const text of ['Draw on "flat-pad"', 'Sign "flat-pad"']) {
      const which = `${phone}, ${text}`;
      const closed = await underKeys(area, keys.slice(0, 1));
      assert.equal((await drawOn(closed, { text })).result, 'pass', which);
      const alone = await drawOn(await underKeys(area, keys), { text });
      assert.deepEqual(
        alone.refused,
        ['DRAW_AREA_TOO_SMALL', 'keyboard', 0],
        `${which}: ${alone.message}`,
      );
      const covered = await underKeys(area, keys, (page, pad) => {
        page.rows.push([page.rows[pad]![0], 'Button', 'clear', area]);
        later(page, [contentOf(page), 'RCTView', 'clear', area, { order: 3 }]);
      });
      const both = await drawOn(covered, { text });
      assert.deepEqual(both.refused, ['DRAW_AREA_TOO_SMALL', 'keyboard-and-others', 0], which);
      assert.equal(
        both.message.split('; blocked by ')[1],
        `the keyboard; button id=clear frame=${area} native (a control overlapping the area); ` +
          `view id=clear frame=${area} (drawn over the area)`,
        which,
      );
      const opened = await openAfterStroke(crossed, keys, text);
      assert.deepEqual(opened.refused, ['DRAW_SURFACE_CHANGED', 'blocker-on-path', 1], which);
      assert.equal(opened.message.split('; blocked by ')[1], 'the keyboard', which);
    }
});

// Intent: the README promises that a refusal names what else is in the way with its kind, so an app's own bar too.
test("an app's bar docked on the keyboard keeps its own name, and the view iOS docks both in does not", async () => {
  // The bar runs from y 390 to 434, and the keyboard from there.
  const { refused, message } = await drawOn(await underKeys([16, 386, 343, 50], SE_BAR));
  assert.deepEqual(refused, ['DRAW_AREA_TOO_SMALL', 'keyboard-and-others', 0]);
  assert.equal(
    message.split('; blocked by ')[1],
    'the keyboard; other no-id frame=0,390,375,44 native (over the area, where React has no such view)',
  );
});

// Intent: the README promises the keyboard reason whenever the keyboard alone leaves no room, also where the Toolbar's
// own reason holds.
test('the keyboard over the pad is named before a Toolbar that nothing proves empty', async () => {
  const toolbar = node(full, { type: 'Toolbar' });
  const keyboard = { x: 0, y: 400, width: 402, height: 474 };
  for (const [open, subreason] of [
    [{}, 'cover-unproven'],
    [{ keyboardVisible: true, keyboardFrame: keyboard }, 'keyboard'],
  ] as const) {
    const f = fake([signatureScreen([toolbar], open)]);
    const result = await runDrawLine(f.port);
    assert.equal(result.kind === 'refuse' && result.code, 'DRAW_AREA_TOO_SMALL');
    assert.equal(result.kind === 'refuse' && result.subreason, subreason);
    assert.equal(f.sent.length, 0);
  }
});

// Intent (a bug this fixes): iOS draws the globe and the microphone below the keyboard frame it reports, and strokes
// went onto that row of the keyboard.
test("no stroke goes to an iOS keyboard's bottom row, and the refusal names the keyboard", async () => {
  const underKeysAndRow = { x: 20, y: 624, width: 362, height: 250 };
  const behindMicrophone = { x: 316, y: 780, width: 80, height: 94 };
  for (const text of ['Sign "Sign here"', 'Draw on "Sign here"'])
    for (const rect of [underKeysAndRow, behindMicrophone]) {
      const f = fake([keyboardOver(rect)], { pixels: ink(), text });
      const result = await runDrawLine(f.port);
      const which = `${text} at y ${rect.y}: ${JSON.stringify(f.sent)}`;
      assert.deepEqual(f.sent, [], which);
      assert.equal(result.kind === 'refuse' && result.code, 'DRAW_AREA_TOO_SMALL', which);
      assert.equal(result.kind === 'refuse' && result.subreason, 'keyboard', which);
    }
});

// Intent (a bug this fixes): in landscape iOS lists its keyboard in the phone's portrait coordinates, and its typing tip,
// which stands in the keyboard's place, as no keyboard at all; strokes went onto both. Recorded on iPhone 17 simulators:
// the pad has room above the keyboard, and the parked keyboard belongs to a hardware keyboard and is off the screen.
const landscape = (
  read: 'open-right' | 'open-left' | 'tip' | 'parked-right' | 'parked-left',
  pad?: Rect,
): Screen =>
  Object.assign(
    join(
      recordedRead('ios-landscape.json', read).map((node, index) => ({
        ...node,
        ...(pad && node.identifier === 'lab-pad' ? { rect: pad } : {}),
        index,
        ref: `@${index}`,
      })),
      [],
    ),
    { coverage: { native: 'complete', react: 'complete' }, keyboardVisible: true },
  );

test('an open iOS keyboard in landscape refuses before the first stroke and is named', async () => {
  for (const read of ['open-right', 'open-left', 'tip'] as const)
    for (const text of ['Sign "Lab pad"', 'Draw on "Lab pad"']) {
      const f = fake([landscape(read)], { pixels: ink(), text });
      const result = await runDrawLine(f.port);
      const which = `${text}, ${read}: ${JSON.stringify(result.kind === 'refuse' && result.message)}`;
      assert.deepEqual(f.sent, [], which);
      assert.equal(result.kind === 'refuse' && result.code, 'DRAW_AREA_TOO_SMALL', which);
      assert.equal(result.kind === 'refuse' && result.subreason, 'keyboard-unplaced', which);
      // A pull request comment finds this refusal by these words (PUBLISHED in packages/qaren-cli/src/report.rs).
      assert.match(
        result.kind === 'refuse' ? result.message : '',
        /^the keyboard is open, but QaReN cannot tell/,
        which,
      );
    }
});

test('an iOS keyboard that opens in landscape stops the remaining strokes', async () => {
  const f = fake((read) => landscape(read < 4 ? 'parked-right' : 'open-right'), {
    text: 'Sign "Lab pad"',
  });
  const result = await runDrawLine(f.port);
  assert.equal(result.kind === 'refuse' && result.subreason, 'blocker-on-path');
  assert.equal(f.sent.length, 3);
});

// The pad contains the entire input layer, but iOS gives the keys in portrait coordinates or lists none.
for (const read of ['open-left', 'open-right', 'tip'] as const)
  test(`landscape ${read}: an unplaced keyboard layer cannot prove a stroke`, async () => {
    const area = { x: 40, y: 212, width: 794, height: 190 };
    const before = landscape('parked-right', area);
    const f = fake([before, before, landscape(read, area)], { text: 'Sign "Lab pad"' });
    const result = await runDrawLine(f.port);
    assert.equal(f.sent.length, 1);
    assert.equal(result.kind, 'refuse');
    assert.equal(result.code, 'DRAW_SURFACE_CHANGED');
    assert.equal(result.subreason, 'blocker-on-path');
    assert.equal(result.message.split('; blocked by ')[1], 'the keyboard');
  });

test('a parked iOS keyboard in landscape leaves the pad free', async () => {
  // In landscape left iOS lists the parked keyboard from x 402 on, which leaves too little of this pad.
  const beside = { x: 368, y: 246, width: 90, height: 62 };
  for (const screen of [
    landscape('parked-right'),
    landscape('parked-left'),
    landscape('parked-left', beside),
  ]) {
    const f = fake([screen], { pixels: ink(), text: 'Draw on "Lab pad"' });
    assert.equal((await runDrawLine(f.port)).kind, 'pass');
    assert.equal(f.sent.length, 4);
  }
});

test('an iOS keyboard whose bottom row rises over the remaining strokes stops with blocker-on-path', async () => {
  // Clear of the frame iOS reports for the keyboard, which ends at y 816.
  const low = { x: 20, y: 812, width: 362, height: 62 };
  const f = fake((read) => (read < 4 ? capture([pad(low)]) : keyboardOver(low)));
  const result = await runDrawLine(f.port);
  assert.equal(result.kind === 'refuse' && result.subreason, 'blocker-on-path');
  assert.equal(f.sent.length, 3);
});

test('a pad with room above an open iOS keyboard is signed there', async () => {
  const f = fake([keyboardOver({ x: 20, y: 314, width: 362, height: 560 })], { pixels: ink() });
  assert.equal((await runDrawLine(f.port)).kind, 'pass');
  assert.equal(f.sent.length, 8);
  // The recorded keyboard is drawn from y 566.
  for (const s of f.sent) assert.ok(Math.max(s.y1, s.y2) < 566, JSON.stringify(s));
});

test('a pad too small to hold the glyph refuses before sending', async () => {
  const f = fake([capture([pad({ x: 21, y: 335, width: 50, height: 22 })])]);
  const result = await runDrawLine(f.port);
  assert.equal(result.kind === 'refuse' && result.code, 'DRAW_AREA_TOO_SMALL');
  assert.equal(result.kind === 'refuse' && result.subreason, undefined);
  assert.equal(f.sent.length, 0);
});

test('withheld screenshots: unverified when a later step can prove it, refused before sending otherwise', async () => {
  const withheld: DrawPixels[] = [{ kind: 'withheld' }];
  const refused = fake([signatureScreen()], { pixels: withheld });
  const before = await runDrawLine(refused.port);
  assert.equal(before.kind === 'refuse' && before.code, 'DRAW_NOT_PROVEN');
  assert.equal(refused.sent.length, 0);

  const proven = fake([signatureScreen()], { pixels: withheld, nextProves: true });
  const result = await runDrawLine(proven.port);
  assert.equal(result.kind, 'unverified');
  assert.equal(proven.sent.length, 8);
});

test('screenshots withheld only after the strokes: unverified when a later step can prove it, DRAW_NOT_PROVEN otherwise', async () => {
  const late: DrawPixels[] = [{ kind: 'crop', crop: crop() }, { kind: 'withheld' }];
  const refused = fake([signatureScreen()], { pixels: late });
  const result = await runDrawLine(refused.port);
  assert.equal(result.kind === 'refuse' && result.code, 'DRAW_NOT_PROVEN');
  assert.equal(result.kind === 'refuse' && result.sent, 8);

  const proven = fake([signatureScreen()], { pixels: late, nextProves: true });
  assert.equal((await runDrawLine(proven.port)).kind, 'unverified');
});

test('an uncertain stroke ends the line without sending another', async () => {
  const f = fake([signatureScreen()], {
    send: (n) =>
      n === 3 ? { kind: 'uncertain', code: 'ACTION_OUTCOME_UNCERTAIN' } : { kind: 'sent' },
  });
  const result = await runDrawLine(f.port);
  assert.equal(result.kind === 'refuse' && result.code, 'ACTION_OUTCOME_UNCERTAIN');
  assert.equal(result.kind === 'refuse' && result.sent, 2);
  assert.equal(f.sent.length, 3);
});

test('a stroke refused before sending keeps its own code, the first and a later one alike', async () => {
  const first = fake([signatureScreen()], {
    send: () => ({ kind: 'not-sent', code: 'ACTION_CONTEXT_CHANGED' }),
  });
  const a = await runDrawLine(first.port);
  assert.equal(a.kind === 'refuse' && a.code, 'ACTION_CONTEXT_CHANGED');
  assert.equal(a.kind === 'refuse' && a.sent, 0);
  assert.equal(first.sent.length, 1);

  const later = fake([signatureScreen()], {
    send: (n) =>
      n === 5 ? { kind: 'not-sent', code: 'ACTION_CONTEXT_CHANGED' } : { kind: 'sent' },
  });
  const b = await runDrawLine(later.port);
  assert.equal(b.kind === 'refuse' && b.code, 'ACTION_CONTEXT_CHANGED');
  assert.equal(b.kind === 'refuse' && b.subreason, undefined);
  assert.equal(
    b.kind === 'refuse' && b.message,
    'stroke 5 of 8 was refused before it reached the app; 4 strokes were sent before it and nothing more was sent',
  );
  assert.equal(b.kind === 'refuse' && b.sent, 4);
  assert.equal(later.sent.length, 5);
});

test('unstable or blank proof crops refuse DRAW_PROOF_UNAVAILABLE, never blaming the app', async () => {
  const flicker = (n: number): DrawPixels => ({ kind: 'crop', crop: crop(n % 2 ? 900 : 0) });
  const unstable = fake([signatureScreen()], {
    pixels: [flicker(0), flicker(1), flicker(2), flicker(3), flicker(4)],
  });
  const a = await runDrawLine(unstable.port);
  assert.equal(a.kind === 'refuse' && a.code, 'DRAW_PROOF_UNAVAILABLE');

  const blank = fake([signatureScreen()], { pixels: [{ kind: 'crop', crop: crop(0, 0) }] });
  const b = await runDrawLine(blank.port);
  assert.equal(b.kind === 'refuse' && b.code, 'DRAW_PROOF_UNAVAILABLE');

  const missing = fake([signatureScreen()], { pixels: [{ kind: 'unavailable' }] });
  const c = await runDrawLine(missing.port);
  assert.equal(c.kind === 'refuse' && c.code, 'DRAW_PROOF_UNAVAILABLE');

  // An all-black picture is a capture the screen withheld, as Android does for a secure window:
  // a change into or out of one is no ink, whichever picture it is.
  const black: DrawPixels = { kind: 'crop', crop: crop(0, 0) };
  for (const [name, pixels] of [
    ['blank proof crops', [{ kind: 'crop', crop: crop() }, black] as DrawPixels[]],
    ['blank baseline', [black, { kind: 'crop', crop: crop(400) }] as DrawPixels[]],
  ] as const) {
    const f = fake([signatureScreen()], { pixels });
    const result = await runDrawLine(f.port);
    assert.equal(result.kind === 'refuse' && result.code, 'DRAW_PROOF_UNAVAILABLE', name);
    assert.equal(f.sent.length, 8, name);
  }

  // A blank picture beside one that failed is still a withheld screen, never a pair to retry;
  // a failed pair with no blank picture is retried, and the next pair can prove ink.
  const ink400: DrawPixels = { kind: 'crop', crop: crop(400) };
  const failed: DrawPixels = { kind: 'unavailable' };
  for (const [name, pixels, code] of [
    [
      'blank then failed',
      [{ kind: 'crop', crop: crop() }, black, failed, ink400],
      'DRAW_PROOF_UNAVAILABLE',
    ],
    [
      'failed then blank',
      [{ kind: 'crop', crop: crop() }, failed, black, ink400],
      'DRAW_PROOF_UNAVAILABLE',
    ],
    ['failed, no blank', [{ kind: 'crop', crop: crop() }, failed, ink400, ink400], undefined],
  ] as const) {
    const f = fake([signatureScreen()], { pixels: [...pixels] as DrawPixels[] });
    const result = await runDrawLine(f.port);
    if (code) assert.equal(result.kind === 'refuse' && result.code, code, name);
    else assert.equal(result.kind === 'pass' && result.proof, 'ink', name);
    assert.equal(f.sent.length, 8, name);
  }
});

test('binding: one pad binds, look-alike siblings and a full-screen backdrop stay ambiguous', () => {
  const sign = target().target;
  const bound = bindSurface(signatureScreen(), sign);
  assert.ok('surface' in bound);
  assert.deepEqual(bound.frame, PAD);
  // A text prompt the runner reports as hittable still sits over the pad.
  assert.ok(
    'surface' in
      bindSurface(capture([pad(), prompt({ type: 'StaticText', hittable: true })]), sign),
  );

  // iOS reports the prompt's plain view as hittable, and a screen with React handlers the capture
  // cannot tie to native views leaves its press unknown: the pad still binds.
  const live = capture([pad(), prompt({ hittable: true })]);
  const livePrompt = live.elements.find(
    (e) => e.label === 'Sign here' && elementFrame(e)?.y === PROMPT.y,
  );
  assert.equal(livePrompt?.semantic?.press, 'unknown');
  const bound2 = bindSurface(live, sign);
  assert.ok('surface' in bound2);
  assert.deepEqual(bound2.frame, PAD);
  // A same-label cell drawn over the pad is a row someone can choose, not its label.
  const cell = bindSurface(
    capture([pad(), node(PROMPT, { type: 'Cell', label: 'Sign here' })]),
    sign,
  );
  assert.equal('code' in cell && cell.code, 'TARGET_AMBIGUOUS');

  const twins = bindSurface(
    capture([pad(), pad({ x: 21, y: 560, width: 360, height: 198 })]),
    sign,
  );
  assert.equal('code' in twins && twins.code, 'TARGET_AMBIGUOUS');

  // A same-label heading outside the pad is not drawn over it, so neither binds.
  const heading = bindSurface(
    capture([
      pad(),
      node({ x: 37, y: 280, width: 328, height: 21 }, { label: 'Sign here', hittable: false }),
    ]),
    sign,
  );
  assert.equal('code' in heading && heading.code, 'TARGET_AMBIGUOUS');

  const backdrop = bindSurface(capture([node(full, { label: 'Sign here' }), prompt()]), sign);
  assert.equal('code' in backdrop && backdrop.code, 'TARGET_AMBIGUOUS');

  const pressable = bindSurface(
    capture([pad(), node(PROMPT, { type: 'Button', label: 'Sign here' })]),
    sign,
  );
  assert.equal('code' in pressable && pressable.code, 'TARGET_AMBIGUOUS');

  const none = bindSurface(capture([continueButton]), sign);
  assert.equal('code' in none && none.code, 'TARGET_NOT_FOUND');
});

// --- Through the walker ---

function png(width: number, height: number, inked: Rect | undefined): Uint8Array {
  const chunk = (type: string, bytes: Uint8Array) => {
    const body = Buffer.concat([Buffer.from(type), bytes]);
    const size = Buffer.alloc(4),
      crc = Buffer.alloc(4);
    size.writeUInt32BE(bytes.length);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([size, body, crc]);
  };
  const raw = Buffer.alloc((width * 3 + 1) * height, 255);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 3 + 1)] = 0;
    if (!inked || y < inked.y || y >= inked.y + inked.height) continue;
    raw.fill(
      0,
      y * (width * 3 + 1) + 1 + inked.x * 3,
      y * (width * 3 + 1) + 1 + (inked.x + inked.width) * 3,
    );
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const email = node(
  { x: 21, y: 250, width: 360, height: 44 },
  { type: 'TextField', label: 'Email' },
);

const signatureError = node(
  { x: 21, y: 200, width: 360, height: 21 },
  { type: 'StaticText', label: 'Signature error' },
);

const sessionExpired = node(
  { x: 21, y: 150, width: 360, height: 44 },
  { type: 'Button', label: 'Session expired' },
);

function walker(
  options: {
    inks?: boolean;
    // Whether the app shows "Signature error" after this many strokes.
    error?: (drawn: number) => boolean;
    // A saved login block, and when the app shows its login wall, which hides Continue.
    login?: { block: string; wall: (state: { drawn: number; filled: number }) => boolean };
    press?: { ok: boolean; proven: boolean };
    fill?: Awaited<ReturnType<WalkerDeps['fill']>>;
    draw?:
      | Awaited<ReturnType<NonNullable<WalkerDeps['draw']>>>
      | ((context: QaDispatchContext) => Awaited<ReturnType<NonNullable<WalkerDeps['draw']>>>);
  } = {},
) {
  const actions: string[] = [];
  let clock = 0;
  let drawn = 0;
  let filled = 0;
  const deps: WalkerDeps = {
    async captureScreen() {
      if (options.login?.wall({ drawn, filled }))
        return capture([pad(), prompt(), email, sessionExpired]);
      if (!options.error) return signatureScreen([email]);
      // A complete React read with no hidden text, so an absence check can conclude.
      return signatureScreen(options.error(drawn) ? [email, signatureError] : [email], {
        reactHostEvidence: {
          hosts: [],
          complete: true,
          typography: {
            version: 1,
            complete: true,
            durationMs: 1,
            coordinateSpace: 'window-points',
            nodes: [],
          },
        },
      });
    },
    async press(ref) {
      actions.push(`press ${ref}`);
      return options.press ?? { ok: true, proven: true };
    },
    async fill(ref, text) {
      filled++;
      actions.push(`fill ${ref} ${text}`);
      return options.fill ?? { ok: true, proven: true };
    },
    async scroll() {
      return { ok: true, proven: false };
    },
    async back() {
      return { ok: true, proven: false };
    },
    async dialog() {
      return { ok: true, proven: true };
    },
    async draw(segment, context) {
      // As the runner clients do: the stroke is authorized before it goes to the device.
      context.authorize();
      drawn++;
      actions.push(`draw ${segment.x1},${segment.y1} ${segment.x2},${segment.y2}`);
      return typeof options.draw === 'function'
        ? options.draw(context)
        : (options.draw ?? { ok: true, proven: false });
    },
    async comparisonScreenshot() {
      return png(
        402,
        874,
        options.inks !== false && drawn > 0 ? { x: 60, y: 360, width: 200, height: 6 } : undefined,
      );
    },
    async screenshot(name) {
      return name;
    },
    now: () => (clock += 10),
    async sleep(ms) {
      clock += ms;
    },
    row: () => undefined,
    platform: 'ios',
    ...(options.login
      ? {
          // Recovery, which replays the login block, runs only where the dev menu can be hidden.
          async hideDevMenu() {
            return { ok: true, proven: true };
          },
          login: {
            marker: { text: 'Session expired' },
            block: { ...parsePlan(options.login.block).blocks![0]!, slug: 'login' },
          },
        }
      : {}),
  };
  return { deps, actions };
}

const SIGN_THEN_CONTINUE = '1. Sign "Sign here"\n2. Tap "Continue"\n';

test('walker: Sign sends each stroke once, passes on ink and keeps an exact selector', async () => {
  const w = walker();
  const plan = parsePlan(SIGN_THEN_CONTINUE);
  assert.ok(plan.blocks, JSON.stringify(plan.refused));
  const report = await runPlan(plan.blocks, w.deps);
  assert.equal(report.verdict, 'PASS', JSON.stringify(report.failure));
  const draws = w.actions.filter((a) => a.startsWith('draw'));
  assert.equal(draws.length, 8);
  assert.equal(new Set(draws).size, 8);
  assert.equal(w.actions.at(-1)?.startsWith('press'), true);
  const sign = report.steps.find((row) => row.line === 1 && row.outcome === 'pass');
  assert.match(String(sign?.reason), /^ink appeared inside the drawing area; 8 of 8 strokes sent$/);
  assert.equal(sign?.unverifiedDraw, undefined);
});

// Intent: the drawing line, not only a Wait or a Tap, asks React what lies over its area.
test('walker: Draw reads the layout of a stack page before it plans and before each stroke', async () => {
  for (const [name, verdict, strokes, layouts] of [
    ['draw-plain', 'PASS', 4, 5],
    ['draw-dim', 'REFUSED', 0, 1],
  ] as const) {
    const w = walker();
    const page = await pageOf(name);
    let reads = 0;
    w.deps.captureScreen = async () => page.screen;
    w.deps.comparisonScreenshot = async () =>
      png(402, 874, w.actions.length ? { x: 60, y: 200, width: 200, height: 6 } : undefined);
    w.deps.coverReads = {
      layout: async () => (reads++, page.react),
      everyView: async () => assert.fail('a drawing never lists every view'),
      dragStart: () => assert.fail('a drawing does not scroll'),
    };
    const report = await runPlan(parsePlan('1. Draw on "flat-pad"\n').blocks!, w.deps);
    assert.equal(report.verdict, verdict, JSON.stringify(report.failure));
    assert.deepEqual([w.actions.length, reads], [strokes, layouts], name);
  }
});

test('walker: a pad that never inks refuses DRAW_NOT_REGISTERED and Continue is not pressed', async () => {
  const w = walker({ inks: false });
  const plan = parsePlan(SIGN_THEN_CONTINUE);
  const outcome = await walkBlock(plan.blocks![0]!, w.deps);
  assert.equal(outcome.refusal?.code, 'DRAW_NOT_REGISTERED');
  assert.doesNotMatch(outcome.refusal?.message ?? '', /^DRAW_/);
  assert.match(String(outcome.failure?.seen), /^DRAW_NOT_REGISTERED: /);
  assert.equal(w.actions.filter((a) => a.startsWith('draw')).length, 8);
  assert.equal(
    w.actions.some((a) => a.startsWith('press')),
    false,
  );
});

test('walker: a refused Sign says its line sent only when a stroke reached or may have reached the app', async () => {
  const refusedLineSent = async (draw: NonNullable<Parameters<typeof walker>[0]>['draw']) => {
    const w = walker({ draw });
    const report = await runPlan(parsePlan(SIGN_THEN_CONTINUE).blocks!, w.deps);
    assert.equal(report.verdict, 'REFUSED', JSON.stringify(report.failure));
    assert.equal(w.actions.filter((a) => a.startsWith('draw')).length, 1);
    return {
      sent: (report as { refusedLineSent?: true }).refusedLineSent,
      seen: report.failure?.seen,
    };
  };
  // The Android runner's front guard refuses at its input edge and attests no input reached the app;
  // the act adapter wraps that thrown refusal as a possible mutation.
  const guarded = await refusedLineSent((context) => {
    try {
      context.refuseFrontEdge('none');
    } catch (error) {
      return {
        ok: false,
        proven: false,
        mutation: 'possible',
        error: `${(error as { code: string }).code}: another view came in front`,
      };
    }
  });
  assert.equal(guarded.sent, undefined);
  assert.match(String(guarded.seen), /nothing was sent/);
  // A handler that reports the blocked stroke as executing nothing.
  const blocked = await refusedLineSent({
    ok: false,
    proven: false,
    executed: false,
    mutation: 'none',
    error: 'FRONT_CHANGED: another view came in front',
  });
  assert.equal(blocked.sent, undefined);
  const possible = await refusedLineSent({
    ok: false,
    proven: false,
    mutation: 'possible',
    error: 'the stroke may have been sent',
  });
  assert.equal(possible.sent, true);
});

async function withPrivateInput<T>(
  deps: WalkerDeps,
  run: () => Promise<T>,
  account = 'private-account',
): Promise<T> {
  const privacy = new ObservedPrivacy();
  deps.privacy = privacy;
  return withInputs(new RunInputs({ ACCOUNT: account }, ['ACCOUNT'], privacy), run);
}

test('walker: with screenshots withheld, Sign passes unverified and the next press proves it', async () => {
  const w = walker();
  const plan = parsePlan(SIGN_THEN_CONTINUE);
  const report = await withPrivateInput(w.deps, () => runPlan(plan.blocks!, w.deps));
  assert.equal(report.verdict, 'PASS', JSON.stringify(report.failure));
  const sign = report.steps.find((row) => row.line === 1 && row.outcome === 'pass');
  assert.match(String(sign?.reason), /^UNVERIFIED_DRAW: /);
  assert.equal(sign?.unverifiedDraw, true);
  assert.equal(w.actions.filter((a) => a.startsWith('draw')).length, 8);
});

test('walker: with screenshots withheld, Sign followed by nothing that proves it refuses before drawing', async () => {
  const w = walker();
  const plan = parsePlan('1. Sign "Sign here"\n');
  const outcome = await withPrivateInput(w.deps, () => walkBlock(plan.blocks![0]!, w.deps));
  assert.equal(outcome.refusal?.code, 'DRAW_NOT_PROVEN');
  assert.equal(w.actions.length, 0);
});

// Intent: a person step reports what a person did, so it never vouches for strokes QaReN could not verify.
test('walker: with screenshots withheld, Sign followed by a person step refuses before drawing', async () => {
  const w = walker();
  const plan = parsePlan(
    '1. Sign "Sign here"\n2. Ask the person to "press Continue" and wait for "Done"\n',
  );
  const outcome = await withPrivateInput(w.deps, () => walkBlock(plan.blocks![0]!, w.deps));
  assert.equal(outcome.refusal?.code, 'DRAW_NOT_PROVEN');
  assert.equal(w.actions.length, 0);
});

test('walker: a step that fails after an unverified draw names the draw', async () => {
  const w = walker({ press: { ok: true, proven: false } });
  const plan = parsePlan(SIGN_THEN_CONTINUE);
  const outcome = await withPrivateInput(w.deps, () => walkBlock(plan.blocks![0]!, w.deps));
  assert.equal(outcome.block.outcome, 'fail');
  const sign = outcome.rows.find((row) => row.line === 1);
  assert.equal(sign?.unverifiedDraw, true);
  const press = outcome.rows.filter((row) => row.line === 2 && row.outcome === 'fail').at(-1);
  assert.match(JSON.stringify(press?.reason), /after the unverified draw on line 1/);
  assert.match(JSON.stringify(outcome.failure?.seen), /after the unverified draw on line 1/);
});

// Intent: the proof reads the fill's reason after masking, so an address sharing letters with UNVERIFIED_FILL must not turn it into proof.
for (const account of ['private-account', 'oliver.miller@example.com'])
  test(`walker: a sent but unverified Fill cannot prove a draw beside the input ${account} and is the authored refusal`, async () => {
    const w = walker({ fill: { ok: true, proven: false, evidence: 'masked' } });
    const fill = w.deps.fill;
    w.deps.fill = (...args) => {
      args[2].authorize();
      return fill(...args);
    };
    const plan = parsePlan('1. Sign "Sign here"\n2. Type "a@b.test" into "Email"\n');
    const report = await withPrivateInput(w.deps, () => runPlan(plan.blocks!, w.deps), account);
    assert.equal(report.verdict, 'REFUSED', JSON.stringify(report.steps));
    assert.equal(report.code, 'DRAW_NOT_PROVEN');
    assert.match(report.message, /^this step passed without its own proof.*line 1$/);
    assert.equal(report.failure?.step, 2);
    assert.equal(w.actions.filter((action) => action.startsWith('fill ')).length, 1);
    assert.equal(report.refusedPlanLine, 2);
    assert.equal(report.refusedLineSent, true);
    const row = report.steps.findLast((step) => step.line === 2);
    assert.equal(row?.origin, 'plan');
    assert.equal(row?.outcome, 'fail');
    assert.match(String(row?.reason), /^DRAW_NOT_PROVEN: /);
  });

// AI-864: a declaration is recorded as declared, not as a check, so the step after it proves the draw.
test('walker: a declaration after an unverified draw leaves the proof to the next step', async () => {
  const w = walker();
  const plan = parsePlan(
    '1. Fill "Email" with input ACCOUNT\n2. Sign "Sign here"\n3. Expect input ACCOUNT on screen\n4. Wait for "Continue" to appear\n',
  );
  assert.ok(plan.blocks, JSON.stringify(plan.refused));
  const report = await withPrivateInput(w.deps, () => runPlan(plan.blocks!, w.deps));
  assert.equal(report.verdict, 'PASS', JSON.stringify(report.failure));
  assert.equal(report.steps.find((row) => row.line === 2)?.unverifiedDraw, true);
  const declaration = report.steps.filter((row) => row.line === 3);
  assert.deepEqual(
    declaration.map((row) => [row.outcome, row.reason]),
    [['declared', undefined]],
  );
  assert.equal(report.steps.filter((row) => row.line === 4).at(-1)?.outcome, 'pass');
});

const SIGN_THEN_ERROR_GONE =
  '1. Wait for "Email" to appear\n2. Sign "Sign here"\n\u2713 "Signature error" is not on screen\n';

test('walker: with screenshots withheld, text already absent before the strokes cannot prove the draw', async () => {
  const w = walker({ error: () => false });
  const plan = parsePlan(SIGN_THEN_ERROR_GONE);
  assert.ok(plan.blocks, JSON.stringify(plan.refused));
  const outcome = await withPrivateInput(w.deps, () => walkBlock(plan.blocks![0]!, w.deps));
  assert.equal(outcome.refusal?.code, 'DRAW_NOT_PROVEN', JSON.stringify(outcome.rows));
  assert.match(
    outcome.refusal?.message ?? '',
    /^this check's text was not proven on screen before .* line 2/,
  );
  assert.equal(outcome.failure?.step, 3);
  assert.equal(outcome.rows.find((row) => row.line === 2)?.unverifiedDraw, true);
  const check = outcome.rows.filter((row) => row.line === 3).at(-1);
  assert.equal(check?.outcome, 'fail');
  assert.match(String(check?.reason), /^DRAW_NOT_PROVEN: /);
  // The check's target may be a private value: the refusal names the line, never the text.
  const report = await withPrivateInput(w.deps, () => runPlan(plan.blocks!, w.deps));
  assert.equal(report.verdict, 'REFUSED', JSON.stringify(report.failure));
  for (const words of [outcome.refusal?.message, check?.reason, report.failure?.seen])
    assert.doesNotMatch(JSON.stringify(words), /Signature error/);
});

test('walker: with screenshots withheld, text that was there before the strokes and is gone after proves the draw', async () => {
  const w = walker({ error: (drawn) => drawn === 0 });
  const plan = parsePlan(SIGN_THEN_ERROR_GONE);
  const report = await withPrivateInput(w.deps, () => runPlan(plan.blocks!, w.deps));
  assert.equal(report.verdict, 'PASS', JSON.stringify(report.failure));
  assert.equal(report.steps.find((row) => row.line === 2)?.unverifiedDraw, true);
  assert.equal(report.steps.filter((row) => row.line === 3).at(-1)?.outcome, 'pass');
  assert.equal(w.actions.filter((a) => a.startsWith('draw')).length, 8);
});

test('walker: an absence check after a draw proven on ink passes when its text was never there', async () => {
  const w = walker({ error: () => false });
  const report = await runPlan(parsePlan(SIGN_THEN_ERROR_GONE).blocks!, w.deps);
  assert.equal(report.verdict, 'PASS', JSON.stringify(report.failure));
  assert.equal(report.steps.find((row) => row.line === 2)?.unverifiedDraw, undefined);
});

const LOGIN_SIGN_THEN_TYPE = '1. Sign "Sign here"\n2. Type "a@b.test" into "Email"\n';

test('walker: a saved login block whose draw nothing in it proves refuses DRAW_NOT_PROVEN', async () => {
  const w = walker({
    fill: { ok: true, proven: false, evidence: 'masked' },
    login: { block: LOGIN_SIGN_THEN_TYPE, wall: ({ filled }) => filled === 0 },
  });
  const plan = parsePlan('1. Tap "Continue"\n');
  const outcome = await withPrivateInput(w.deps, () => walkBlock(plan.blocks![0]!, w.deps));
  assert.equal(outcome.refusal?.code, 'DRAW_NOT_PROVEN', JSON.stringify(outcome.rows));
  // The block's own lines, not the plan's: line 2 of the login proved nothing about its line 1.
  assert.match(
    outcome.refusal?.message ?? '',
    /^in the saved login block, line 2: this step passed without its own proof.*line 1$/,
  );
  assert.equal(
    outcome.rows.some((row) => row.block === 'login' && row.unverifiedDraw),
    true,
  );
  assert.equal(
    w.actions.some((a) => a.startsWith('press')),
    false,
  );
  // Only the login's strokes reached the app: the refused plan Tap sent nothing of its own.
  const again = walker({
    fill: { ok: true, proven: false, evidence: 'masked' },
    login: { block: LOGIN_SIGN_THEN_TYPE, wall: ({ filled }) => filled === 0 },
  });
  const report = await withPrivateInput(again.deps, () =>
    inMock(() => runPlan(plan.blocks!, again.deps)),
  );
  assert.equal(report.verdict, 'REFUSED', JSON.stringify(report.failure));
  // A mocked run's advice is picked from this word, never from the message.
  assert.equal('remedy' in report && report.remedy, 'login-draw');
  assert.equal(outcome.refusal && 'remedy' in outcome.refusal, false);
  assert.equal(report.failure?.step, 1);
  assert.equal(again.actions.filter((a) => a.startsWith('draw')).length, 8);
  assert.equal((report as { refusedLineSent?: true }).refusedLineSent, undefined);
});

test('walker: a saved login block that ends on a draw does not count the plan step after it as proof', async () => {
  const w = walker({
    login: {
      block: '1. Type "a@b.test" into "Email"\n2. Sign "Sign here"\n',
      wall: ({ drawn }) => drawn === 0,
    },
  });
  const plan = parsePlan('1. Tap "Continue"\n');
  const outcome = await withPrivateInput(w.deps, () => walkBlock(plan.blocks![0]!, w.deps));
  assert.equal(outcome.refusal?.code, 'DRAW_NOT_PROVEN', JSON.stringify(outcome.rows));
  assert.match(
    outcome.refusal?.message ?? '',
    /^in the saved login block, line 2: .*the next step is not a Tap, Fill, Wait or check/,
  );
  assert.equal(w.actions.filter((a) => a.startsWith('draw')).length, 0);
});

// Intent: the next action is chosen by the drawing's own reason, and its line is the login block's, not the plan's.
test('walker: a drawing the saved login block has no room for keeps its reason and names the block', async () => {
  const w = walker({
    login: { block: '1. Sign "Sign here"\n2. Tap "Continue"\n', wall: () => true },
  });
  const banner = node(full, { identifier: 'Toolbar' });
  w.deps.captureScreen = async () =>
    capture([pad(), prompt(), sessionExpired, banner], {
      keyboardVisible: true,
      keyboardFrame: { x: 0, y: 400, width: 402, height: 474 },
    });
  const outcome = await runPlan(parsePlan('1. Tap "Settings"\n').blocks!, w.deps);
  assert.equal(outcome.verdict, 'REFUSED', JSON.stringify(outcome.failure));
  assert.equal('code' in outcome && outcome.code, 'DRAW_AREA_TOO_SMALL');
  assert.equal(outcome.failure?.subreason, 'keyboard-and-others');
  assert.equal(outcome.failure?.cause, 'saved_login');
  assert.deepEqual(w.actions, []);
});

test('walker: a draw a saved login block proves itself passes, and the plan step retries after it', async () => {
  const w = walker({
    login: { block: LOGIN_SIGN_THEN_TYPE, wall: ({ filled }) => filled === 0 },
  });
  const plan = parsePlan('1. Tap "Continue"\n');
  const report = await withPrivateInput(w.deps, () => runPlan(plan.blocks!, w.deps));
  assert.equal(report.verdict, 'PASS', JSON.stringify(report.failure));
  assert.equal(report.recoveries, 1);
  assert.equal(w.actions.filter((a) => a.startsWith('draw')).length, 8);
  assert.equal(w.actions.at(-1)?.startsWith('press'), true);
});

test('walker: a login replay inside the step that proves the plan draw leaves that draw to the step', async () => {
  const w = walker({
    login: {
      block: '1. Type "a@b.test" into "Email"\n',
      wall: (s) => s.drawn > 0 && s.filled === 0,
    },
  });
  const report = await withPrivateInput(w.deps, () =>
    runPlan(parsePlan(SIGN_THEN_CONTINUE).blocks!, w.deps),
  );
  assert.equal(report.verdict, 'PASS', JSON.stringify(report.failure));
  assert.equal(report.recoveries, 1);
  assert.equal(report.steps.find((row) => row.line === 1)?.unverifiedDraw, true);
  assert.equal(report.steps.filter((row) => row.line === 2).at(-1)?.outcome, 'pass');
});

// --- Grammar and saved blocks ---

test('grammar: Sign and Draw on claim a quoted area; sign-in lines keep their own route', () => {
  for (const [text, style, quoted] of [
    ['Sign "signature-pad"', 'sign', 'signature-pad'],
    ['sign on "Sign here"', 'sign', 'Sign here'],
    ['Draw "canvas"', 'line', 'canvas'],
    ['Draw on \u201ccanvas\u201d', 'line', 'canvas'],
  ] as const) {
    const step = parseDrawStep(text);
    assert.ok(step && 'kind' in step, text);
    assert.equal(step.style, style, text);
    assert.equal(step.target.quoted, quoted, text);
  }
  for (const text of [
    'Sign in',
    'Sign up',
    'Sign out of the app',
    'Sign off',
    'Sign-in with Apple',
    'Sign in with "Google"',
  ])
    assert.equal(parseDrawStep(text), null, text);
  for (const text of ['Sign the form', 'Draw a circle', 'Sign "a" and "b"', 'Draw on canvas'])
    assert.deepEqual(parseDrawStep(text), { refuse: DRAW_REPAIR }, text);
  const plan = parsePlan('1. Sign the contract\n');
  assert.equal(plan.blocks, undefined);
  assert.equal(plan.refused?.[0]?.reason, DRAW_REPAIR);
  const signIn = parsePlan('1. Tap "Sign in"\n2. Sign "pad"\n');
  assert.deepEqual(
    signIn.blocks?.[0]?.items.map((item) => item.kind),
    ['press', 'draw'],
  );
});

test('saved blocks keep a draw marker, never a tap, and replay it by its exact selector', () => {
  const block = parsePlan(SIGN_THEN_CONTINUE).blocks![0]!;
  const row = (line: number, selector: { id?: string; text?: string }) => ({
    block: block.slug,
    line,
    text: block.items[line - 1]!.raw,
    attempt: 1,
    kind: 'step' as const,
    resolvedBy: 'exact' as const,
    t: 0,
    outcome: 'pass' as const,
    selector,
  });
  const rows = [row(1, { text: 'Sign here' }), row(2, { text: 'Continue' })];
  const saved = serializeBlock(block, rows, { appId: 'com.test', platform: 'ios' });
  assert.ok('yaml' in saved, JSON.stringify(saved));
  assert.match(saved.yaml, /\n# 1\. Sign "Sign here"\n# qaren: draw sign text "Sign here"\n/);
  assert.doesNotMatch(saved.yaml.split('# 2.')[0]!, /tapOn/);
  const stored = readBlock(saved.yaml);
  assert.ok(stored && !('invalid' in stored), JSON.stringify(stored));
  assert.equal(stored.steps[0]?.kind, 'draw');
  assert.equal(stored.steps[0]?.style, 'sign');
  assert.deepEqual(stored.steps[0]?.selector, { text: 'Sign here' });
  assert.equal(storedFits(block, stored, saved.yaml, { appId: 'com.test', platform: 'ios' }), true);
  const replay = replayBlock(block, stored);
  const draw = replay.items[0]!;
  assert.equal(draw.kind, 'draw');
  assert.equal(draw.kind === 'draw' && draw.target.exact, 'text');

  const line = parsePlan('1. Draw on "canvas"\n').blocks![0]!;
  assert.equal(storedFits(line, stored, saved.yaml, { appId: 'com.test', platform: 'ios' }), false);
  for (const tampered of [
    saved.yaml.replace('# qaren: draw sign text', '# qaren: draw line text'),
    saved.yaml.replace('# qaren: draw sign text "Sign here"', '# qaren: draw sign text Sign here'),
  ]) {
    const read = readBlock(tampered);
    assert.ok(
      !read ||
        'invalid' in read ||
        !storedFits(block, read, tampered, { appId: 'com.test', platform: 'ios' }),
      tampered,
    );
  }
});

test('a saved Sign whose stored testID names nothing re-walks from its words and draws once', async () => {
  const block = parsePlan(SIGN_THEN_CONTINUE).blocks![0]!;
  const rows = [
    { line: 1, selector: { id: 'signature-pad' } },
    { line: 2, selector: { text: 'Continue' } },
  ].map(({ line, selector }) => ({
    block: block.slug,
    line,
    text: block.items[line - 1]!.raw,
    attempt: 1,
    kind: 'step' as const,
    resolvedBy: 'exact' as const,
    t: 0,
    outcome: 'pass' as const,
    selector,
  }));
  const saved = serializeBlock(block, rows, { appId: 'com.test', platform: 'ios' });
  assert.ok('yaml' in saved, JSON.stringify(saved));
  const dir = mkdtempSync(joinPath(tmpdir(), 'qaren-draw-replay-'));
  mkdirSync(joinPath(dir, '.qaren'));
  const store: BlockStore = { appRoot: dir, platform: 'ios', appId: 'com.test' };
  try {
    writeBlock(dir, block.slug, saved.yaml);
    // The pad now carries only its label, so the stored testID matches nothing.
    const w = walker();
    const report = await runPlan(parsePlan(SIGN_THEN_CONTINUE).blocks!, w.deps, [], store);
    assert.equal(report.verdict, 'PASS', JSON.stringify(report.failure));
    assert.match(report.path ?? '', /^replay→walk@/);
    const missed = report.steps.find((row) => row.line === 1 && row.outcome === 'retry');
    assert.match(String(missed?.reason), /^TARGET_NOT_FOUND: .*; re-walking from this line$/);
    assert.equal(w.actions.filter((a) => a.startsWith('draw')).length, 8);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a Sign whose screen cannot be read names the window Android has in front only before its first stroke', async () => {
  const refusal = {
    code: 'ANDROID_WALK_NOT_RESPONDING_IN_FRONT',
    message: 'front: system-dialog; reason: not-responding; process: system-ui',
  };
  for (const strokesFirst of [false, true]) {
    const w = walker();
    const read = w.deps.captureScreen;
    let asked = 0;
    w.deps.platform = 'android';
    w.deps.captureScreen = async (input) => {
      if (!strokesFirst || w.actions.length > 0) throw new NativeCaptureError();
      return read(input);
    };
    w.deps.failureFront = async () => {
      asked++;
      return { refusal, clause: `; ${refusal.message}` };
    };
    const result = await runPlan(parsePlan(SIGN_THEN_CONTINUE).blocks!, w.deps);
    assert.equal(result.verdict, 'REFUSED');
    assert.equal(result.code, strokesFirst ? 'NATIVE_CAPTURE_UNAVAILABLE' : refusal.code);
    assert.equal(w.actions.length > 0, strokesFirst);
    assert.equal(asked, strokesFirst ? 0 : 1);
    if (!strokesFirst) assert.equal(result.message, refusal.message);
  }
});

test('a replayed Sign whose stored selector matches more than one pad stays terminal', async () => {
  const block = parsePlan(SIGN_THEN_CONTINUE).blocks![0]!;
  const twoPads = capture([
    node(PAD, { label: 'Sign here' }),
    node({ ...PAD, y: 560 }, { label: 'Sign here' }),
  ]);
  const w = walker();
  w.deps.captureScreen = async () => twoPads;
  const replay = {
    ...block,
    items: block.items.map((item) =>
      item.kind === 'draw'
        ? { ...item, target: { quoted: 'Sign here', phrase: 'Sign here', exact: 'text' as const } }
        : item,
    ),
  };
  const outcome = await walkBlock(replay, w.deps, 0, [], undefined, undefined, { mode: 'replay' });
  assert.equal(outcome.miss, undefined);
  assert.match(String(outcome.failure?.seen), /^TARGET_AMBIGUOUS: /);
  assert.equal(w.actions.filter((a) => a.startsWith('draw')).length, 0);
});

test('ink threshold: 0.2% of the crop and at least 48 pixels, on a stable crop', () => {
  const before = crop();
  assert.equal(drawPixelChange(before, crop(47), crop(47)), 'unchanged');
  assert.equal(drawPixelChange(before, crop(48), crop(48)), 'changed');
  // Ten pixels moving between the two later crops is 0.2% of this crop: no proof either way.
  assert.equal(drawPixelChange(before, crop(0), crop(10)), 'unstable');
  assert.equal(drawPixelChange(before, crop(), { ...crop(), x: 1 }), undefined);
  assert.equal(blankCrop(crop(0, 0)), true);
  assert.equal(blankCrop(crop(0, 9)), false);
});

// Intent: on Android, strokes stay off the status bar, which the runner's touch guard
// refuses to cross. A 150 dp pad at the top edge of a 1080x2340 screen. The bar is 200 px because the
// 48 dp every Android draw keeps clear (132 px) already lifts these strokes past a 136 px one.
for (const [text, strokes] of [
  ['Sign "Sign here"', 8],
  ['Draw on "Sign here"', 4],
] as const)
  test(`Android: ${text} stays below a status bar over the top of the pad`, async () => {
    const root: Rect = { x: 0, y: 0, width: 1080, height: 2340 };
    const nodes: ProjectedNode[] = [
      { type: 'Application', rect: root, depth: 0 },
      { type: 'Window', rect: root, depth: 1, parentIndex: 0 },
      pad({ x: 0, y: 0, width: 1080, height: 413 }),
    ];
    const screen = join(
      nodes.map((n, index) => ({ hittable: true, ...n, index, ref: `@${index}` })),
      [],
    );
    screen.coverage = { native: 'complete', react: 'complete' };
    Object.assign(screen, { keyboardVisible: false, pointScale: 2.75, statusBarBottom: 200 });
    const f = fake([screen], { pixels: ink(), text });
    f.port.platform = 'android';
    assert.equal((await runDrawLine(f.port)).kind, 'pass');
    assert.equal(f.sent.length, strokes);
    for (const { y1, y2 } of f.sent) assert.ok(Math.min(y1, y2) >= 200, `${y1} -> ${y2}`);
  });

test('Android draws each stroke as one runner drag between rounded pixel points', () => {
  assert.deepEqual(drawCliArgs({ x1: 10.4, y1: 20.6, x2: 300, y2: 40.5 }), [
    'scroll',
    '10',
    '21',
    '300',
    '41',
    String(DRAW_DRAG_MS),
  ]);
});
