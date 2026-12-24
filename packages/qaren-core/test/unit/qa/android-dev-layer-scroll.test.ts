// Expo's empty dev-menu layer during a scroll-until. Android sorts it before or after the app by the app's own
// scroll position, so its place in the capture says nothing about what lies over a list.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { captureScreen } from '../../../dist/qa/capture.js';
import { parsePlan, parseStep } from '../../../dist/qa/plan.js';
import {
  horizontalScrollBand,
  plainScrollBand,
  scrollTargetCovered,
  scrollUntilBand,
} from '../../../dist/qa/resolve.js';
import { join, touchPolicy, type NativeNode, type Screen } from '../../../dist/qa/screen.js';
import { walkBlock } from '../../../dist/qa/walker.js';
import {
  REQUIRED_ANDROID_COMMANDS,
  REQUIRED_ANDROID_FEATURES,
  RUNNER_PROTOCOL_VERSION,
} from '../../../dist/runners/protocol.js';
import { classifyAndroidHealth } from '../../../dist/runners/qaren-android-runner-client.js';
import { scriptedJudge, walker } from './judgment-fixtures.ts';

type Rect = NonNullable<NativeNode['rect']>;
type Tree = Partial<NativeNode> & { type: string; rect: Rect; children?: Tree[] };

const FULL = { x: 0, y: 0, width: 1080, height: 2340 };
const ROW = 176;
const view = (type: string, children: Tree[] = [], extra: Partial<Tree> = {}): Tree => ({
  type: `android.${type}`,
  rect: FULL,
  children,
  ...extra,
});

const ordered = (tree: Tree, drawingOrder: number): Tree => ({ ...tree, drawingOrder });

// The layer with the menu button off, as an API 37 emulator reports it over a development build.
const layer = (inner: Partial<Tree> = {}, host: Partial<Tree> = {}): Tree =>
  view('widget.LinearLayout', [
    {
      type: 'androidx.compose.ui.platform.ComposeView',
      rect: FULL,
      children: [view('view.View', [], inner)],
      ...host,
    },
  ]);

// Every node of a tree at that size, and for a rectangle without one, marked invisible as the device does.
const sized = (tree: Tree, rect: Rect): Tree => ({
  ...tree,
  rect,
  visibleToUser: rect.width > 0 && rect.x < FULL.width,
  children: tree.children?.map((child) => sized(child, rect)),
});

// Rows `from` to `from + 12` of a list that fills the screen.
const list = (from: number, extra: Tree[] = []): Tree =>
  view(
    'widget.ScrollView',
    [
      ...Array.from({ length: 13 }, (_, i) =>
        view('widget.TextView', [], {
          identifier: `row-${from + i}`,
          label: `Row ${from + i}`,
          rect: { x: 0, y: 52 + i * ROW, width: 1080, height: ROW },
        }),
      ),
      ...extra,
    ],
    { identifier: 'list' },
  );

const surface = (app: Tree[]) => view('widget.FrameLayout', [view('view.ViewGroup', app)]);

// Expo's container: the React surface and the layer, side by side.
function container(app: Tree[], where: 'before' | 'after', devLayer: Tree = layer()) {
  const react = ordered(surface(app), 2);
  const siblings = where === 'after' ? [react, devLayer] : [devLayer, react];
  return view('widget.FrameLayout', siblings);
}

const screen = (app: Tree[], where: 'before' | 'after', devLayer?: Tree) =>
  windowOf([container(app, where, devLayer)]);

const windowOf = (content: Tree[]): Screen => ({
  ...join(captured(content), [], 'app', { native: 'complete', react: 'complete' }),
  pointScale: 2.75,
  statusBarBottom: 66,
  keyboardVisible: false,
});

// `content` is what the app handed Android as the activity's content, and what it added beside that.
function captured(content: Tree[]): NativeNode[] {
  const window = ['', '', 'action_bar_root', 'content'].reduceRight<Tree[]>(
    (children, identifier, i) => [
      view(`widget.${i % 2 ? 'FrameLayout' : 'LinearLayout'}`, children, { identifier }),
    ],
    content,
  );
  const nodes: NativeNode[] = [];
  const add = ({ children, ...node }: Tree, parentIndex?: number) => {
    const index = nodes.length;
    nodes.push({
      hittable: true,
      enabled: true,
      visibleToUser: true,
      clickable: false,
      ...node,
      ref: `@e${index}`,
      index,
      ...(parentIndex === undefined ? {} : { parentIndex }),
    });
    for (const child of children ?? []) add(child, index);
  };
  add({
    type: 'Application',
    rect: FULL,
    hittable: false,
    children: [
      {
        type: 'Window',
        rect: FULL,
        hittable: false,
        children: [view('widget.FrameLayout', window)],
      },
    ],
  });
  return nodes;
}

const until = (line: string) => {
  const step = parseStep(line);
  assert.ok(step && !('refuse' in step) && step.kind === 'scroll' && step.until);
  return step.until;
};
const row30 = until('Scroll down until "row-30"');
const byId = (on: Screen, id: string) => on.elements.find((element) => element.testID === id)!;
// The view a cover test puts over the list: full screen unless told otherwise.
const appView = (rect: Rect = FULL, extra: Partial<Tree> = {}): Tree =>
  view('view.ViewGroup', [], { identifier: 'cover', rect, ...extra });

test('the empty layer listed after the app leaves the list its whole band and its rows uncovered', () => {
  for (const where of ['before', 'after'] as const) {
    const on = screen([list(6)], where);
    assert.deepEqual(scrollUntilBand(row30, on), FULL, where);
    assert.equal(scrollTargetCovered(byId(on, 'row-12'), on), false, where);
  }
});

// Walks a scroll-until over `at`, one screen per drag made.
async function walked(at: Screen[], id: string) {
  const f = walker(
    at,
    scriptedJudge(() => assert.fail('unexpected model call')),
  );
  let drags = 0;
  f.deps.platform = 'android';
  f.deps.captureScreen = async () => at[Math.min(drags, at.length - 1)];
  f.deps.scroll = async (_direction, context, _clearance, band) => {
    if (!band || band.height < 48)
      return {
        ok: false,
        mutation: 'none',
        error: `SCROLL_BAND_TOO_SMALL: the ${band?.height}px band cannot host a 48px drag`,
      } as never;
    context!.authorize();
    drags++;
    return { ok: true, proven: true };
  };
  const plan = parsePlan(`1. Scroll down until "${id}"\n`).blocks![0];
  const result = await walkBlock(plan, f.deps);
  return { outcome: result.block.outcome, failure: JSON.stringify(result.failure ?? ''), drags };
}

test('a scroll-until goes on past the point where Android lists the layer after the app', async () => {
  const at = [screen([list(0)], 'before'), screen([list(9)], 'after'), screen([list(18)], 'after')];
  const { outcome, failure, drags } = await walked(at, 'row-30');
  assert.equal(outcome, 'pass', failure);
  assert.equal(drags, 2);
});

test('a real view over the list still takes its room, whichever side the layer is listed on', () => {
  for (const where of ['before', 'after'] as const) {
    const whole = screen([list(6), appView()], where);
    assert.equal(scrollUntilBand(row30, whole)!.height, 0, where);
    assert.equal(scrollTargetCovered(byId(whole, 'row-12'), whole), true, where);

    const part = screen([list(6), appView({ x: 0, y: 1515, width: 1080, height: 825 })], where);
    assert.deepEqual(scrollUntilBand(row30, part), { ...FULL, height: 1515 - 4 * 2.75 }, where);
    assert.equal(scrollTargetCovered(byId(part, 'row-16'), part), true, where);
  }
});

test('a layer that holds or does anything still takes the room of the list', () => {
  const button = view('widget.Button', [], {
    label: 'Reload',
    rect: { x: 400, y: 900, width: 280, height: 140 },
  });
  for (const [name, devLayer] of [
    ['content in the view', layer({ children: [button] })],
    ['a second view in the host', layer({}, { children: [view('view.View'), view('view.View')] })],
    ['a host with nothing captured in it', layer({}, { children: [] })],
    ['a view that takes a press', layer({ clickable: true })],
    ['a labelled view', layer({ label: 'Dev menu' })],
    ['a view with an identifier', layer({ identifier: 'dev-menu' })],
    ['a view with a value', layer({ value: 'on' })],
    ['a view of another size', layer({ rect: { ...FULL, height: 2000 } })],
    ['a holder of another type', { ...layer(), type: 'android.widget.RelativeLayout' }],
  ] as const)
    assert.equal(scrollUntilBand(row30, screen([list(6)], 'after', devLayer))!.height, 0, name);
});

test("the same nesting inside the app's own views is a cover", () => {
  // No layer of Expo's is in this window, and the view around the copy carries the content view's own name, which
  // any testID may repeat.
  const copy = view('view.ViewGroup', [container([list(6)], 'after')], { identifier: 'content' });
  const on = windowOf([surface([copy])]);
  assert.equal(scrollUntilBand(row30, on)!.height, 0);
  assert.equal(scrollTargetCovered(byId(on, 'row-12'), on), true);
});

const frame = (...children: Tree[]) => view('widget.FrameLayout', children);

test('a second Compose view that covers nothing leaves the empty layer ignored', () => {
  const none = sized(layer(), { x: 0, y: 0, width: 0, height: 0 });
  const away = sized(frame(layer()), { ...FULL, x: FULL.width });
  const small = sized(frame(layer()), { x: 100, y: 900, width: 300, height: 120 });
  const react = surface([list(6)]);
  for (const [name, content] of [
    [
      'without a size in the React surface',
      [frame({ ...react, children: [...react.children!, none] }, layer())],
    ],
    ["without a size in Expo's container", [frame(react, layer(), none)]],
    ["without a size beside Expo's container", [frame(react, layer()), none]],
    ['off the screen', [container([list(6), away], 'after')]],
    ['small, in a row of the list', [container([list(6, [small])], 'after')]],
  ] as const) {
    const on = windowOf([...content]);
    assert.deepEqual(scrollUntilBand(row30, on), FULL, name);
    assert.equal(scrollTargetCovered(byId(on, 'row-12'), on), false, name);
  }
});

test("an app overlay of the layer's shape is a cover, wherever the app put it over its root", () => {
  const react = surface([list(6)]);
  for (const where of ['before', 'after'] as const) {
    // Drawn below the app, so that only the overlay beside it can cover the list.
    const expo = container([list(6)], where, ordered(layer(), 1));
    for (const [name, content] of [
      ["beside Expo's container", [expo, layer()]],
      ["beside the React surface, with no container of Expo's", [react, layer()]],
      ["in the app's wrapper of Expo's container", [frame(expo, layer())]],
      [
        "in the app's wrapper of a deeper container",
        [frame(frame(view('view.ViewGroup', [expo])), layer())],
      ],
      [
        "in the app's wrapper of a deeper and smaller container",
        [
          frame(
            frame(view('view.ViewGroup', [sized(expo, { ...FULL, y: 66, height: 2274 })])),
            layer(),
          ),
        ],
      ],
      [
        "on a native screen of the app over Expo's container",
        [ordered(container([], where), 1), ordered(container([list(6)], 'after'), 2)],
      ],
      ["in the app's wrapper of a framed React surface", [frame(frame(react), layer())]],
    ] as const) {
      const on = windowOf([...content]);
      assert.equal(scrollUntilBand(row30, on)!.height, 0, `${name}, ${where}`);
      assert.equal(scrollTargetCovered(byId(on, 'row-12'), on), true, `${name}, ${where}`);
    }
  }
});

test("an installed release build has no layer of Expo's, so the same shape there is a cover", async () => {
  const nodes = captured([container([list(6)], 'after')]);
  const read = (release: { releaseApp?: true }) =>
    captureScreen({
      ...release,
      native: async () => ({ nodes, pointScale: 2.75, statusBarBottom: 66 }),
      react: async () => ({}),
    });
  const development = await read({});
  assert.deepEqual(scrollUntilBand(row30, development), FULL);
  assert.equal(scrollTargetCovered(byId(development, 'row-12'), development), false);
  const release = await read({ releaseApp: true });
  assert.equal(scrollUntilBand(row30, release)!.height, 0);
  assert.equal(scrollTargetCovered(byId(release, 'row-12'), release), true);
});

test('a sideways list keeps its band under the layer, and none under a real view', () => {
  const rail = { x: 0, y: 700, width: 1080, height: 330 };
  const chips = view(
    'widget.HorizontalScrollView',
    [view('widget.TextView', [], { identifier: 'chip-0', label: 'Chip 0', rect: rail })],
    { identifier: 'chips', rect: rail },
  );
  const app = [list(6, [chips])];
  const first = screen(app, 'before');
  const last = screen(app, 'after');
  const band = horizontalScrollBand(byId(first, 'chips'), first);
  assert.equal(band.status, 'clear');
  assert.deepEqual(horizontalScrollBand(byId(last, 'chips'), last), band);
  const under = screen([...app, appView()], 'after');
  assert.equal(horizontalScrollBand(byId(under, 'chips'), under).status, 'overlay-cut');
});

test('plain Scroll is not changed: the layer listed last stays an unproven cover it may drag through', () => {
  const plain = plainScrollBand(screen([list(6)], 'after'), 'down', 'android');
  assert.equal(plain.unproven, true);
  assert.deepEqual(plain.band, FULL);
});

type Saved = [
  parent: number,
  type: string,
  testID: string,
  rect: [number, number, number, number],
  drawingOrder: number,
  flags: string,
];
const saved: { screens: Record<string, Saved[]> } = JSON.parse(
  readFileSync(
    new URL('../../fixtures/android-presence/scroll-until-cover-captures.json', import.meta.url),
    'utf8',
  ),
);
type Change = (node: NativeNode) => Partial<NativeNode>;

// A saved screen as the runner sends it, under its two window nodes.
function savedNodes(name: string, change: Change = () => ({})): NativeNode[] {
  const nodes = [
    { type: 'Application', rect: FULL },
    { type: 'Window', rect: FULL, parentIndex: 0 },
    ...saved.screens[name].map(([parent, type, identifier, rect, drawingOrder, flags]) => ({
      type: type.startsWith('androidx.') ? type : `android.${type}`,
      identifier,
      label: flags.includes('t') ? 'text' : '',
      rect: { x: rect[0], y: rect[1], width: rect[2], height: rect[3] },
      visibleToUser: rect[2] > 0 && rect[3] > 0,
      hittable: rect[2] > 0 && rect[3] > 0 && !flags.includes('d'),
      enabled: !flags.includes('d'),
      clickable: flags.includes('c'),
      scrollable: flags.includes('s'),
      drawingOrder,
      parentIndex: parent + 2,
    })),
  ].map((node, index) => ({ hittable: false, ...node, ref: `@e${index}`, index }) as NativeNode);
  return nodes.map((node) => ({ ...node, ...change(node) }));
}

const savedScreen = (
  name: string,
  change?: Change,
  native: 'complete' | 'incomplete' = 'complete',
): Screen => ({
  ...join(savedNodes(name, change), [], 'app', { native, react: 'complete' }),
  pointScale: 2.75,
  statusBarBottom: 66,
  keyboardVisible: false,
});

const offered = (on: Screen, id: string) => scrollUntilBand(until(`Scroll until "${id}"`), on)!;
// A row in the middle of the list of each saved screen.
const rowOn = (on: Screen) =>
  on.elements.find((e) => /^(layer-)?row-(5|6|12|15|25)$/.test(e.testID ?? ''))!;
const free = (on: Screen, name: string) => {
  assert.equal(offered(on, 'row-99').height, FULL.height, name);
  assert.equal(scrollTargetCovered(rowOn(on), on), false, name);
};
const refused = (on: Screen, name: string) => {
  const row = rowOn(on);
  assert.equal(offered(on, 'row-99').height, 0, `${name}: a row to scroll to`);
  assert.equal(offered(on, row.testID!).height, 0, `${name}: a row under the cover`);
  assert.equal(scrollTargetCovered(row, on), true, name);
};
// Places in the 'plain cover' screen.
const COVER = 19;
const LIST = 20;
const at =
  (changes: Record<number, Partial<NativeNode>>): Change =>
  (node) =>
    changes[node.index!] ?? {};

test('a cover Android lists before the list still stops the drag', () => {
  for (const name of ['plain cover', 'pressable cover', 'cover with text'])
    refused(savedScreen(name), name);
});

test('a scroll-until neither drags over such a cover nor passes on a row under it', async () => {
  for (const id of ['row-99', 'row-5']) {
    const { outcome, failure, drags } = await walked([savedScreen('plain cover')], id);
    assert.equal(outcome, 'fail', id);
    assert.match(failure, /SCROLL_BAND_TOO_SMALL: the 0px band/, id);
    assert.equal(drags, 0, id);
  }
});

test('a view Android draws under the list takes none of its room', () => {
  free(savedScreen('plain'), "the app's root view, listed before the list");
  free(
    savedScreen('plain cover', at({ [COVER]: { drawingOrder: 1 }, [LIST]: { drawingOrder: 2 } })),
    'the same view drawn under the list',
  );
  assert.equal(offered(savedScreen('nested list'), 'layer-room-99').height, 708);
  const part = savedScreen('cover over the lower part');
  assert.deepEqual(offered(part, 'row-99'), { ...FULL, height: 1287 - 4 * 2.75 });
});

test('a view before the list is a cover unless Android proves that it draws the view first', () => {
  for (const [name, changes] of [
    ['no order for the view', { [COVER]: { drawingOrder: undefined } }],
    ['no order for the list', { [LIST]: { drawingOrder: undefined } }],
    ['no order from Android', { [COVER]: { drawingOrder: 0 } }],
    ['one order for both', { [COVER]: { drawingOrder: 1 } }],
  ] as const)
    refused(savedScreen('plain cover', at(changes)), name);
  const older = savedScreen('plain', () => ({ drawingOrder: undefined }));
  refused(older, 'a screen without any order');
  // Under a node the runner dropped, children of two parents can carry one order.
  refused(savedScreen('plain', undefined, 'incomplete'), 'a read that is not whole');
});

test('a runner that sends no drawing order is rebuilt before it reads a screen', () => {
  const health = {
    protocolVersion: RUNNER_PROTOCOL_VERSION,
    commands: [...REQUIRED_ANDROID_COMMANDS],
    capabilities: REQUIRED_ANDROID_FEATURES.filter((name) => name !== 'DRAWING_ORDER_V1'),
  };
  assert.deepEqual(classifyAndroidHealth(health), {
    compatible: false,
    reason: 'missing-features',
    missing: ['DRAWING_ORDER_V1'],
  });
  const capabilities = [...REQUIRED_ANDROID_FEATURES];
  assert.deepEqual(classifyAndroidHealth({ ...health, capabilities }), { compatible: true });
});

test('a disabled view or a text over the list is a cover too', () => {
  const disabled = { enabled: false, hittable: false };
  refused(savedScreen('plain cover', at({ [COVER]: disabled })), 'disabled');
  const text = { type: 'android.widget.TextView', label: 'Loading' };
  refused(savedScreen('plain cover', at({ [COVER]: text })), 'text');
  // Listed after the list, where only its kind would leave it out.
  for (const extra of [disabled, text])
    refused(
      screen([ordered(list(6), 1), appView(FULL, { drawingOrder: 2, ...extra })], 'after'),
      'after',
    );
});

test('the keyboard takes no more of the list than without the layer', () => {
  const frame = { x: 0, y: 1500, width: 1080, height: 840 };
  const typing = (where: 'before' | 'after') => {
    const nodes = captured([container([ordered(list(6), 1)], where)]);
    const keyboard = { type: 'Keyboard', rect: frame, enabled: true, hittable: false };
    nodes.push({ ...keyboard, ref: '@keyboard', index: nodes.length, parentIndex: 0 });
    const joined = join(nodes, [], 'app', { native: 'complete', react: 'complete' });
    const on = { ...joined, pointScale: 2.75, keyboardVisible: true, keyboardFrame: frame };
    return ['row-8', 'row-15'].map((id) => [
      offered(on, id),
      scrollTargetCovered(byId(on, id), on),
    ]);
  };
  assert.deepEqual(typing('after'), typing('before'));
  assert.equal(typing('after')[0][1], false);
});

test('a cover beside a view around the list counts, and one around both does not', () => {
  const wrapped = (extra: Partial<Tree>) => view('view.ViewGroup', [list(6)], extra);
  const cover = (drawingOrder: number) => appView(FULL, { drawingOrder });
  const over = screen([cover(2), wrapped({ drawingOrder: 1 })], 'after');
  refused(over, 'over the wrapper');
  const under = screen([cover(1), wrapped({ drawingOrder: 2 })], 'after');
  free(under, 'under the wrapper');
  // Only the branches where the two part can be compared.
  const deeper = screen(
    [view('view.ViewGroup', [cover(1)], { drawingOrder: 2 }), wrapped({ drawingOrder: 1 })],
    'after',
  );
  refused(deeper, 'first in a view that is drawn over the wrapper');
});

test('a cover over a nested list does not hand the drag to the list around both', () => {
  const nested = (rect: Rect, beside: Tree[]) =>
    screen(
      [
        view('widget.ScrollView', [
          ordered(sized({ ...list(6), identifier: 'nested' }, rect), 1),
          ...beside,
        ]),
      ],
      'after',
    );
  const button = view('widget.Button', [], {
    label: 'Buy',
    drawingOrder: 3,
    rect: { ...FULL, y: 200, height: 140 },
  });
  for (const [name, beside] of [
    ['without children', [appView(FULL, { drawingOrder: 2 })]],
    ['with a button', [appView(FULL, { drawingOrder: 2, children: [button] })]],
  ] as const)
    assert.equal(offered(nested(FULL, [...beside]), 'row-99').height, 0, name);
  // A nested list that only peeks in is still left for the list around it, whatever stands beside it.
  const peeking = nested({ ...FULL, height: 40 }, [button]);
  assert.deepEqual(offered(peeking, 'row-99'), FULL);
});

test("React Native's debugging overlay is no cover, and nothing that only resembles it is left out", () => {
  const inner = (extra: Partial<Tree> = {}) => view('view.View', [], { drawingOrder: 1, ...extra });
  const overlay = (children = [inner()], extra: Partial<Tree> = {}) =>
    view('view.ViewGroup', children, { drawingOrder: 2, ...extra });
  const root = (...app: Tree[]) => view('view.ViewGroup', app, { drawingOrder: 1 });
  const on = (inSurface: Tree[], beside: Tree[] = []) =>
    windowOf([frame(...beside, frame(...inSurface), layer())]);
  const app = root(ordered(list(6), 1));
  free(on([overlay(), app]), 'the overlay itself');

  const group = 'android.view.ViewGroup';
  const small = { x: 500, y: 1100, width: 80, height: 80 };
  for (const [name, like] of [
    ['a view that takes a press', on([overlay([inner()], { clickable: true }), app])],
    ['a view that holds one that takes a press', on([overlay([inner({ clickable: true })]), app])],
    ['a named view', on([overlay([inner()], { identifier: 'scrim' }), app])],
    ['a view that holds a named one', on([overlay([inner({ identifier: 'scrim' })]), app])],
    ['a view that holds a labelled one', on([overlay([inner({ label: 'Loading' })]), app])],
    ['a view that holds nothing', on([overlay([]), app])],
    [
      'a view that holds two',
      on([overlay([inner(), inner({ drawingOrder: 2, rect: small })]), app]),
    ],
    ['a view that holds a React view', on([overlay([inner({ type: group })]), app])],
    ['a view that holds more', on([overlay([inner({ children: [inner({ rect: small })] })]), app])],
    ['a view of another type', on([overlay([inner()], { type: 'android.widget.ImageView' }), app])],
    ['a second one beside it', on([overlay(), overlay([inner()], { drawingOrder: 3 }), app])],
    ["the same view in the app's root", on([overlay(), root(overlay(), ordered(list(6), 1))])],
    ["the same view in the app's root alone", on([root(overlay(), ordered(list(6), 1))])],
  ] as const)
    refused(like, name);

  const half = sized(overlay(), { ...FULL, height: 1000 });
  const { y, height } = offered(on([half, app]), 'row-99');
  assert.deepEqual([y, height], [1000 + 4 * 2.75, 1340 - 4 * 2.75], 'a smaller one');
});

test('a sideways list has no room under a cover listed before it', () => {
  const rail = { x: 0, y: 700, width: 1080, height: 330 };
  const chip = view('widget.TextView', [], { identifier: 'chip-0', label: 'Chip 0', rect: rail });
  const chips = view('widget.HorizontalScrollView', [chip], { identifier: 'chips', rect: rail });
  const band = (drawingOrder: number) => {
    const under = view('view.ViewGroup', [chips], { drawingOrder: 2 });
    const on = screen([appView(FULL, { drawingOrder }), under], 'after');
    return horizontalScrollBand(byId(on, 'chips'), on).status;
  };
  assert.equal(band(1), 'clear');
  assert.equal(band(3), 'overlay-cut');
});

test('without the empty layer after the list, and for plain Scroll, a cover before the list is not read', () => {
  const app = (rect: Rect) => [
    appView(rect, { drawingOrder: 2 }),
    view('view.ViewGroup', [list(6)], { drawingOrder: 1 }),
  ];
  assert.deepEqual(scrollUntilBand(row30, screen(app(FULL), 'before')), FULL);
  // A cover that React proves to take touches is the only kind that stops a plain Scroll at its centre.
  const hosts = ['cover', 'list'].map((testID) => {
    return { testID, role: null, roleSource: 'none', capabilities: {}, pointerEvents: 'auto' };
  });
  const rect = { x: 0, y: 0, width: FULL.width / 2.75, height: FULL.height / 2.75 };
  const typography = {
    version: 1,
    complete: true,
    durationMs: 1,
    coordinateSpace: 'window-points',
    nodes: hosts.map((_, hostIndex) => {
      const place = { hostIndex, parentHostIndex: null, rootIndex: 0, hostType: 'RCTView' };
      return { ...place, rect, text: { kind: 'none' } };
    }),
  };
  const evidence = { complete: true, hosts, typography } as never;
  const nodes = captured([container(app(FULL), 'after')]);
  const read = { native: 'complete', react: 'complete' } as const;
  const seen = nodes.map(({ index }) => ({ index, status: 'observed', labelSource: 'direct' }));
  const presence = { source: 'android-a11y-live', nodes: seen, pointScale: 2.75 } as never;
  const on = { ...join(nodes, [], 'app', read, evidence, presence), pointScale: 2.75 };
  assert.equal(touchPolicy(byId(on, 'cover')), 'opaque');
  const plain = plainScrollBand(on, 'down', 'android');
  assert.deepEqual([plain.band, plain.unproven], [FULL, true]);
});
