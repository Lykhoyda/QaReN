// A plain Scroll on iOS under a see-through layer that may take its drag. Holds the code to the plain Scroll rules in
// packages/qaren-cli/README.md: only a cover proven to take touches refuses the scroll or is cut from the drag, and a
// drag that left every view inside the list in place passes with `list_did_not_move`.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parsePlan } from '../../../dist/qa/plan.js';
import {
  NativeSnapshotIncomplete,
  ReactCaptureIncomplete,
} from '../../../dist/qa/private-input.js';
import { plainScrollBand } from '../../../dist/qa/resolve.js';
import { join, type Screen } from '../../../dist/qa/screen.js';
import { listStayed } from '../../../dist/qa/scroll-motion.js';
import { renderReason } from '../../../dist/qa/untrusted.js';
import { walkBlock } from '../../../dist/qa/walker.js';
import { scriptedJudge, walker } from './judgment-fixtures.ts';

type PointerEvents = 'none' | 'box-none';
type Rect = { x: number; y: number; width: number; height: number };
interface Layer {
  testID?: string;
  pointerEvents?: PointerEvents;
  parentPointerEvents?: PointerEvents;
  rect?: Rect;
  // How often iOS lists it, how many React views it has, and where React places them; else once, one and at `rect`.
  listed?: number;
  views?: number;
  reactRect?: Rect;
  // Listed after everything else, wherever it starts.
  last?: true;
}
// The Test App's unnamed-cards list: how far it was scrolled past the recorded place, the layers over it from back to
// front, and how often its own `Presses` text above the list counted a touch.
interface AppState {
  scrolled: number;
  presses: number;
  layers?: Layer[];
  // What the first row of the iOS 26.5 list is called once the drag renamed it.
  firstRow?: string;
  // A button that iOS does not list, as in p9-obs27-presence.json.
  reactOnlyButton?: true;
}

const fixture = (path: string) =>
  JSON.parse(readFileSync(new URL(`../../fixtures/${path}.json`, import.meta.url), 'utf8'))
    .joinArgs;
const recorded = (name: string) => fixture(`ios-hidden-card/${name}`);
const screenOf = (args: any): Screen => ({
  ...join(
    args.nodes,
    args.digest,
    args.front,
    args.coverage,
    args.reactHostEvidence,
    args.nativePresence,
    args.nativeAcquisition,
  ),
  captureCoverage: { native: args.nativeAcquisition, react: args.coverage.react },
});
// `join` finds a parent by its place in the list, so an added or removed view moves every number after it.
const renumber = (nodes: any[]) => {
  const place = new Map(nodes.map((n, i) => [n.index, i]));
  for (const node of nodes) {
    node.index = place.get(node.index);
    node.ref = `@e${node.index}`;
    if (node.parentIndex !== undefined) node.parentIndex = place.get(node.parentIndex);
  }
};
// Where the view that holds the list is. iOS lists the views in one parent by their top edge, then by their left edge and,
// at one frame, by their drawing order. This view fills the screen's width, so `reading` compares the top edges alone.
const LAYER = { x: 0, y: 224.66666412353516, width: 402, height: 649.3333129882813 };

// One real iOS reading of that screen, changed only where the app state differs from the recorded one. `late` is an
// ordinary one that also asked for React's layout and got no answer in time: every fact React had for it is missing.
function reading(state: AppState, mode: 'ordinary' | 'layout' | 'presence' | 'late'): Screen {
  const presence = recorded('g5-obs27-presence');
  const args = mode === 'presence' ? presence : recorded('g5-obs25-ordinary');
  const { nodes, reactHostEvidence: react } = args;
  if (mode === 'layout') react.typography = presence.reactHostEvidence.typography;
  const list = nodes.find((n: any) => n.type === 'ScrollView');
  const bar = (n: any) => /scroll bar/.test(n.label ?? '');
  const inList = (n: any): boolean =>
    n.parentIndex !== undefined &&
    (n.parentIndex === list.index || inList(nodes.find((p: any) => p.index === n.parentIndex)));
  for (const node of nodes) {
    if (inList(node) && !bar(node)) node.rect.y -= state.scrolled;
    if (node.label?.startsWith('Presses: ')) node.label = `Presses: ${state.presses}`;
  }
  const host = (extra: object) =>
    react.hosts.push({ role: null, roleSource: 'none', capabilities: {}, ...extra }) - 1;
  const place = (hostIndex: number, parentHostIndex: number | null, rect: Rect) =>
    react.typography?.nodes.push({
      hostIndex,
      parentHostIndex,
      rootIndex: 0,
      hostType: 'RCTView',
      rect: { ...rect },
      text: { kind: 'none' },
    });
  const inside = nodes.find((n: any) => n.index === list.parentIndex);
  const app = nodes.find((n: any) => n.index === inside.parentIndex);
  for (const layer of state.layers ?? []) {
    const { testID, pointerEvents, parentPointerEvents, rect = LAYER } = layer;
    for (let i = 0; i < (layer.listed ?? 1); i += 1) {
      const index = nodes.length;
      const at = rect.y < inside.rect.y && !layer.last ? nodes.indexOf(inside) : index;
      nodes.splice(at, 0, {
        ref: `@e${index}`,
        index,
        parentIndex: app.index,
        depth: app.depth + 1,
        type: 'Other',
        ...(testID ? { identifier: testID } : { label: 'Backdrop' }),
        enabled: true,
        hittable: true,
        rect: { ...rect },
      });
      args.nativePresence?.nodes.splice(at, 0, { status: 'observed', labelSource: 'direct' });
      renumber(nodes);
    }
    const parent = host(parentPointerEvents ? { pointerEvents: parentPointerEvents } : {});
    place(parent, null, rect);
    for (let i = 0; i < (layer.views ?? 1); i += 1) {
      const view = host({
        ...(testID ? { testID } : {}),
        ...(pointerEvents ? { pointerEvents } : {}),
      });
      place(view, parent, layer.reactRect ?? rect);
    }
  }
  if (state.reactOnlyButton) {
    const button = {
      testID: 'qa-hidden-card-open-popup',
      role: 'button',
      capabilities: { press: true, fill: false },
    };
    const hostIndex = host({ ...button, roleSource: 'host' });
    place(hostIndex, null, { x: 16, y: 900, width: 120, height: 44 });
    args.digest.push({ ...button, text: 'Open popup', hostIndex });
  }
  if (mode === 'late') {
    args.digest = [];
    args.reactHostEvidence = undefined;
    args.coverage.react = 'unknown';
  }
  return screenOf(args);
}

// One real reading of another screen, where iOS 26.5 lists the full-screen layer before the list it is drawn over. The
// drag that was sent there changed these two texts and nothing else.
function listedFirst({ presses, firstRow }: AppState): Screen {
  const args = fixture('ios-26-5/scroll-under-layer-ordinary');
  // The row has a testID; iOS gives its label to the two plain views around the rows as well.
  for (const node of args.nodes) if (firstRow && node.label === 'Row 1') node.label = firstRow;
  for (const node of args.nodes)
    if (presses && node.label)
      node.label = node.label
        .replace('Reading time: 3', 'Reading time: 5')
        .replace('cover touches 0', `cover touches ${presses}`);
  return screenOf(args);
}

// Walks one `Scroll down` against that app. `drag` is what the app does with it, `cutOff` ends every second read early,
// `late` lets every read of React's layout run out of time, and `ordinary` replaces the ordinary reading.
async function scroll(
  layers: Layer[],
  {
    drag,
    cutOff = false,
    late = false,
    reactOnlyButton,
    ordinary = (app) => reading(app, 'ordinary'),
  }: {
    drag: (app: AppState) => void;
    cutOff?: boolean;
    late?: boolean;
    reactOnlyButton?: true;
    ordinary?: (app: AppState) => Screen;
  },
) {
  const app: AppState = { scrolled: 0, presses: 0, layers, reactOnlyButton };
  const f = walker(
    [],
    scriptedJudge(() => {
      throw new Error('unexpected model call');
    }),
  );
  f.deps.platform = 'ios';
  f.deps.captureScreen = async (options) => {
    if (options?.platformPresence && cutOff)
      throw new NativeSnapshotIncomplete(
        64,
        [
          'read=presence',
          'verdict=degraded',
          'presence-incomplete=revalidation:enumeration-changed',
        ],
        2,
        4_400,
      );
    if (options?.typography) return reading(app, late ? 'late' : 'layout');
    return options?.platformPresence ? reading(app, 'presence') : ordinary(app);
  };
  f.deps.coverReads = {
    layout: async () => {
      if (late) throw new ReactCaptureIncomplete('deadline');
      return reading(app, 'layout').reactHostEvidence;
    },
    everyView: async () => {
      throw new Error('a plain Scroll reads no other views');
    },
    dragStart: () => {
      throw new Error('a plain Scroll asks for no start of its drag');
    },
  };
  f.deps.scroll = async (_direction, context) => {
    context!.authorize();
    f.actions.push('drag');
    drag(app);
    return { ok: true, proven: true };
  };
  const { blocks } = parsePlan('1. Scroll down\n');
  const result = await walkBlock(blocks![0], f.deps);
  return { drags: f.actions.length, result, row: result.rows.at(-1)! };
}

const layerTakesIt = (app: AppState) => void (app.presses += 1);
const listMoves = (app: AppState) => void (app.scrolled += 230);
const TAGGED = { testID: 'qa-read-cover' };
// Also over the header that stands above the list in the same parent.
const HIGHER = { x: 0, y: 116, width: 402, height: 758 };
// The empty view of its own that iOS 27.2 lists last on every screen. React has no view for it.
const TOOLBAR: Layer = {
  testID: 'Toolbar',
  views: 0,
  rect: { x: 0, y: 0, width: 402, height: 874 },
  last: true,
};

for (const cutOff of [false, true]) {
  const when = cutOff ? 'after a second read cut short' : 'after a complete second read';

  test(`a layer without a testID that takes the drag gets one drag and a marked pass ${when}`, async () => {
    const { drags, result, row } = await scroll([{}], { drag: layerTakesIt, cutOff });
    assert.equal(drags, 1);
    assert.equal(result.block.outcome, 'pass');
    assert.deepEqual(row.scrollDetail, { status: 'list_did_not_move', attempts: 1 });
    assert.match(
      renderReason(row.reason!, (s) => s),
      /^SCROLL_LIST_DID_NOT_MOVE: /,
    );
  });

  test(`a list that moves under a layer without a testID passes unmarked ${when}`, async () => {
    const { drags, result, row } = await scroll([{ pointerEvents: 'none' }], {
      drag: listMoves,
      cutOff,
    });
    assert.equal(drags, 1);
    assert.equal(result.block.outcome, 'pass');
    assert.equal(row.scrollDetail, undefined);
    assert.equal(row.reason, undefined);
  });
}

test('a layer with a testID that starts above the list gets one drag and a marked pass', async () => {
  const { drags, result, row } = await scroll([], { drag: layerTakesIt, ordinary: listedFirst });
  assert.equal(drags, 1);
  assert.equal(result.block.outcome, 'pass');
  assert.deepEqual(row.scrollDetail, { status: 'list_did_not_move', attempts: 1 });
});

test('a drag that only changes the label of the first row gets a marked pass', async () => {
  const { drags, result, row } = await scroll([], {
    drag: (app) => void (app.firstRow = 'Row 1, seen'),
    ordinary: listedFirst,
  });
  assert.equal(drags, 1);
  assert.equal(result.block.outcome, 'pass');
  assert.deepEqual(row.scrollDetail, { status: 'list_did_not_move', attempts: 1 });
});

// A list at its end reads the same: it stays in place while something else on the screen changes.
test('a list with nothing over it that stays in place beside other movement passes with the mark', async () => {
  const { drags, result, row } = await scroll([], { drag: layerTakesIt });
  assert.equal(drags, 1);
  assert.equal(result.block.outcome, 'pass');
  assert.equal(row.outcome, 'pass');
  assert.deepEqual(row.scrollDetail, { status: 'list_did_not_move', attempts: 1 });
});

for (const [name, layers] of [
  ['under a layer', [{}]],
  ['with nothing over the list', []],
] as const)
  test(`only the mark is noted when just the second drag changed the screen ${name}`, async () => {
    let sent = 0;
    const { drags, result } = await scroll([...layers], {
      drag: (app) => void (app.presses = sent++),
    });
    assert.equal(drags, 2);
    assert.equal(result.block.outcome, 'pass');
    assert.deepEqual(
      result.rows.flatMap((row) => row.scrollDetail ?? []),
      [{ status: 'list_did_not_move', attempts: 2 }],
    );
  });

// After a complete second read, plain-scroll.test.ts owns the layer that takes touches, the box-none one and the one
// under a none parent.
test('a layer with a testID that starts level with the list and takes touches is refused before any drag after a second read cut short', async () => {
  const { drags, result } = await scroll([TAGGED], { drag: layerTakesIt, cutOff: true });
  assert.equal(drags, 0);
  assert.equal(result.block.outcome, 'fail');
  assert.equal(result.failure?.cause, 'scroll_container_unreachable');
});

test('a layer with a testID that starts above the list gets one drag and a marked pass after a second read cut short', async () => {
  const { drags, result, row } = await scroll([{ ...TAGGED, rect: HIGHER }, TOOLBAR], {
    drag: layerTakesIt,
    cutOff: true,
  });
  assert.equal(drags, 1);
  assert.equal(result.block.outcome, 'pass');
  assert.deepEqual(row.scrollDetail, { status: 'list_did_not_move', attempts: 1 });
});

for (const [name, layer] of [
  ['is box-none itself', { pointerEvents: 'box-none' }],
  ['has a parent that is none', { parentPointerEvents: 'none' }],
  ['stands one point off its React view', { reactRect: { ...LAYER, y: LAYER.y + 1 } }],
  ['shares its testID with a second React view', { views: 2 }],
  ['shares its testID with a second element', { listed: 2 }],
] as const)
  test(`a layer with a testID that ${name} never stops the drag after a second read cut short`, async () => {
    const { drags, result, row } = await scroll([{ ...TAGGED, ...layer }], {
      drag: listMoves,
      cutOff: true,
    });
    assert.equal(drags, 1);
    assert.equal(result.block.outcome, 'pass');
    assert.equal(row.scrollDetail, undefined);
  });

test('a footer with a testID that takes touches is cut from the drag after a second read cut short', async () => {
  const footer = { testID: 'qa-read-footer', rect: { x: 0, y: 774, width: 402, height: 100 } };
  const { row } = await scroll([{}, footer], { drag: layerTakesIt, cutOff: true });
  const { y, height } = row.scrollBand!.band!;
  // Four points of clearance above the footer's top edge.
  assert.equal(y + height, 770);
});

test("a late read of React's layout never makes an unchanged screen look changed", async () => {
  const { drags, result, row } = await scroll([{}], {
    drag: () => {},
    cutOff: true,
    late: true,
    reactOnlyButton: true,
  });
  assert.equal(drags, 2);
  assert.equal(result.block.outcome, 'pass');
  // The recorded list goes on below its lower edge.
  assert.deepEqual(row.scrollDetail, { status: 'no_visible_change_content_remains', attempts: 2 });
});

for (const mode of ['ordinary', 'presence'] as const) {
  const at = (scrolled: number) => reading({ scrolled, presses: 0 }, mode);
  const stayed = (before: Screen, after: Screen) => {
    const { container } = plainScrollBand(before, 'down', 'ios');
    return listStayed(container!, before, after);
  };

  test(`a list moved by one point did not stay in the ${mode} reading`, () => {
    assert.equal(stayed(at(0), at(1)), false);
  });

  test(`a text without a testID that changed is no proof that a list stayed in the ${mode} reading`, () => {
    const after = at(0);
    for (const element of after.elements)
      if (element.label === 'Plans') element.label = 'Plans (3)';
    assert.equal(stayed(at(0), after), false);
  });

  test(`rows without names are no proof that a list stayed in the ${mode} reading`, () => {
    // The recorded rows are three nameless buttons of one size; without the title their scroll bars alone have a name.
    const nameless = () => {
      const screen = at(0);
      for (const element of screen.elements) if (element.label === 'Plans') delete element.label;
      return screen;
    };
    assert.equal(stayed(nameless(), nameless()), false);
  });
}

test('recycled rows that share a testID and moved by one row are no proof that a list stayed', () => {
  // The rows of the iOS 26.5 reading as the cells of a native list: straight in the list, each a plain view with one card.
  const at = (moved: number) => {
    const args = fixture('ios-26-5/scroll-under-layer-ordinary');
    const list = args.nodes.find((n: any) => n.type === 'ScrollView');
    args.nodes = args.nodes.flatMap((node: any) => {
      if (node.parentIndex === list.index) return [];
      if (!node.identifier?.startsWith('qa-read-row-')) return [node];
      const row = Number(node.identifier.slice('qa-read-row-'.length));
      const cell = { ...node, parentIndex: list.index, label: `Row ${row + moved}` };
      delete cell.identifier;
      return [cell, { ...cell, index: 1_000 + row, parentIndex: node.index, identifier: 'card' }];
    });
    renumber(args.nodes);
    return screenOf(args);
  };
  const { container } = plainScrollBand(at(0), 'down', 'ios');
  assert.equal(listStayed(container!, at(0), at(0)), true);
  assert.equal(listStayed(container!, at(0), at(1)), false);
});
