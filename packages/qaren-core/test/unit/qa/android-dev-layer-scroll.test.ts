// Expo's empty dev-menu layer during a scroll-until. Android sorts it before or after the app by the app's own
// scroll position, so its place in the capture says nothing about what lies over a list.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { captureScreen } from '../../../dist/qa/capture.js';
import { parsePlan, parseStep } from '../../../dist/qa/plan.js';
import {
  horizontalScrollBand,
  plainScrollBand,
  scrollTargetCovered,
  scrollUntilBand,
} from '../../../dist/qa/resolve.js';
import { join, type NativeNode, type Screen } from '../../../dist/qa/screen.js';
import { walkBlock } from '../../../dist/qa/walker.js';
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
  const siblings = where === 'after' ? [surface(app), devLayer] : [devLayer, surface(app)];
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

test('a scroll-until goes on past the point where Android lists the layer after the app', async () => {
  const at = [screen([list(0)], 'before'), screen([list(9)], 'after'), screen([list(18)], 'after')];
  const f = walker(
    at,
    scriptedJudge(() => assert.fail('unexpected model call')),
  );
  let drags = 0;
  f.deps.platform = 'android';
  f.deps.captureScreen = async () => at[drags];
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
  const result = await walkBlock(parsePlan('1. Scroll down until "row-30"\n').blocks![0], f.deps);
  assert.equal(result.block.outcome, 'pass', JSON.stringify(result.failure ?? ''));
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
    const expo = container([list(6)], where);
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
        [container([], where), container([list(6)], 'after')],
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
