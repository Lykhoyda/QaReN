// A plain Scroll on iOS under a see-through layer that may take its drag. Holds the code to the plain Scroll rules in
// packages/qaren-cli/README.md: only a cover proven to take touches refuses the scroll or is cut from the drag, and a
// drag that left every view inside the list in place passes with `list_did_not_move`.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parsePlan } from '../../../dist/qa/plan.js';
import {
  applyNativePrivateInputs,
  NativeSnapshotIncomplete,
  ReactCaptureIncomplete,
} from '../../../dist/qa/private-input.js';
import { ObservedPrivacy } from '../../../dist/qa/privacy.js';
import { plainScrollBand } from '../../../dist/qa/resolve.js';
import { join, type Screen, validateReactHostEvidence } from '../../../dist/qa/screen.js';
import { listStayed } from '../../../dist/qa/scroll-motion.js';
import { renderReason } from '../../../dist/qa/untrusted.js';
import { runPlan, walkBlock } from '../../../dist/qa/walker.js';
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
  // Stands in the app's top window, not beside the list. The short read leaves that window out where a higher one looks
  // the same.
  topWindow?: 'listed' | 'left out';
  // The native type iOS lists it as; else a plain view.
  type?: string;
  // The role React gives it as a pressable view; else React names no role and no press.
  role?: string;
}
// The Test App's unnamed-cards list: how far it was scrolled past the recorded place, the layers over it from back to
// front, and how often its own `Presses` text above the list counted a touch.
interface AppState {
  scrolled: number;
  presses: number;
  layers?: Layer[];
  firstRow?: string;
  lowerBy?: number;
  header?: string;
  secureField?: boolean;
  // A button that iOS does not list, as in p9-obs27-presence.json.
  reactOnlyButton?: true;
}

const fixture = (path: string) =>
  JSON.parse(readFileSync(new URL(`../../fixtures/${path}.json`, import.meta.url), 'utf8'))
    .joinArgs;
const recorded = (name: string) => fixture(`ios-hidden-card/${name}`);
const screenOf = (args: any): Screen => {
  const react = args.reactHostEvidence && validateReactHostEvidence(args.reactHostEvidence);
  assert.equal(!react, !args.reactHostEvidence, 'QaReN drops this React evidence as malformed');
  return {
    ...join(
      args.nodes,
      args.digest,
      args.front,
      args.coverage,
      react,
      args.nativePresence,
      args.nativeAcquisition,
    ),
    captureCoverage: { native: args.nativeAcquisition, react: args.coverage.react },
  };
};
const isInside = (nodes: any[], container: any, n: any): boolean =>
  n.parentIndex !== undefined &&
  (n.parentIndex === container.index ||
    isInside(
      nodes,
      container,
      nodes.find((p) => p.index === n.parentIndex),
    ));
// React names what a view can do in two lists: its host evidence holds only what is true, its pressable views both facts.
const pressableHost = (role: string) => ({
  role,
  roleSource: 'accessibilityRole',
  capabilities: { press: true },
});
const pressableEntry = (role: string, hostIndex: number, testID?: string) => ({
  role,
  capabilities: { press: true, fill: false },
  testID,
  hostIndex,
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
  for (const node of nodes) {
    if (isInside(nodes, list, node) && !bar(node)) node.rect.y -= state.scrolled;
    if (node.label?.startsWith('Presses: '))
      node.label = state.header ?? `Presses: ${state.presses}`;
    if (state.lowerBy && (node === list || isInside(nodes, list, node)))
      node.rect.y += state.lowerBy;
    if (state.firstRow && node.type === 'StaticText' && node.label === 'Plans')
      node.label = state.firstRow;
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
  // The full read lists the app's windows from the back to the front, the short one the other way round.
  const top = nodes.findLast((n: any) => n.type === 'Window');
  for (const layer of state.layers ?? []) {
    const { testID, pointerEvents, parentPointerEvents, rect = LAYER, type = 'Other' } = layer;
    for (let i = 0; i < (layer.listed ?? 1); i += 1) {
      const index = nodes.length;
      const at = layer.topWindow
        ? nodes.indexOf(top) + 1
        : rect.y < inside.rect.y && !layer.last
          ? nodes.indexOf(inside)
          : index;
      const parent = !layer.topWindow
        ? app
        : layer.topWindow === 'listed' || mode === 'presence'
          ? top
          : nodes[0];
      nodes.splice(at, 0, {
        ref: `@e${index}`,
        index,
        parentIndex: parent.index,
        depth: parent.depth + 1,
        type,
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
        ...(layer.role ? pressableHost(layer.role) : {}),
      });
      place(view, parent, layer.reactRect ?? rect);
      if (layer.role) args.digest.push(pressableEntry(layer.role, view, testID));
    }
  }
  if (state.reactOnlyButton) {
    const testID = 'qa-hidden-card-open-popup';
    const hostIndex = host({ testID, ...pressableHost('button') });
    place(hostIndex, null, { x: 16, y: 900, width: 120, height: 44 });
    args.digest.push({ ...pressableEntry('button', hostIndex, testID), text: 'Open popup' });
  }
  if (state.secureField) {
    const index = nodes.length;
    nodes.push({
      ref: `@e${index}`,
      index,
      parentIndex: list.index,
      depth: list.depth + 1,
      type: 'SecureTextField',
      identifier: 'pin',
      value: '••••',
      enabled: true,
      hittable: true,
      rect: { x: 24, y: 500, width: 300, height: 44 },
    });
    args.nativePresence?.nodes.push({ status: 'observed', labelSource: 'direct' });
    return applyNativePrivateInputs(screenOf(args), nodes);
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

// One real iOS 27.2 reading of a page of a stack: a list, a cover with a testID that takes touches over all of it, and the
// empty Toolbar of its own that iOS lists last on every such page. `edit` changes it before QaReN sees it.
type Page = { nodes: any[]; [key: string]: any };
function stackPage({ scrolled, presses }: AppState, edit: (page: Page) => void): Screen {
  const args: Page = fixture('ios-27-2/stack-list-under-cover-ordinary');
  const list = args.nodes.find((n) => n.type === 'ScrollView');
  for (const node of args.nodes) {
    if (isInside(args.nodes, list, node) && !/scroll bar/.test(node.label ?? ''))
      node.rect.y -= scrolled;
    if (node.label === 'Cover touches: 0') node.label = `Cover touches: ${presses}`;
  }
  edit(args);
  renumber(args.nodes);
  return screenOf(args);
}

// Walks one `Scroll down` against that app. `drag` is what the app does with it, `cutOff` ends every second read early,
// `late` lets every read of React's layout run out of time, `ordinary` replaces the ordinary reading, and `installed` is
// a release build, which has no React to ask.
async function scroll(
  layers: Layer[],
  {
    drag,
    cutOff = false,
    late = false,
    installed = false,
    reactOnlyButton,
    ordinary = (app) => reading(app, 'ordinary'),
  }: {
    drag: (app: AppState) => void;
    cutOff?: boolean;
    late?: boolean;
    installed?: boolean;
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
  let slower = 0;
  f.deps.captureScreen = async (options) => {
    if (options?.platformPresence) slower += 1;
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
  if (installed) f.deps.releaseApp = true;
  else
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
  return { drags: f.actions.length, slower, result, row: result.rows.at(-1)! };
}

const layerTakesIt = (app: AppState) => void (app.presses += 1);
const listMoves = (app: AppState) => void (app.scrolled += 230);
const TAGGED = { testID: 'qa-read-cover' };
// Also over the header that stands above the list in the same parent.
const HIGHER = { x: 0, y: 116, width: 402, height: 758 };
// The empty view of its own that iOS 27.2 lists last on every page of a stack. React has no view for it.
const TOOLBAR: Layer = {
  testID: 'Toolbar',
  type: 'Toolbar',
  views: 0,
  rect: { x: 0, y: 0, width: 402, height: 874 },
  last: true,
};

// The plain Scroll and video publication contracts apply to the whole walk, not just the drag's row.
const THROUGH: Layer[] = [{ ...TAGGED, pointerEvents: 'box-none' }, TOOLBAR];
type Read = (app: AppState, mode: 'ordinary' | 'presence', drags: number) => Screen;
async function journey(
  plan: string,
  read: Read,
  {
    layers = THROUGH,
    drag,
    policy,
    privacy,
  }: {
    layers?: Layer[];
    drag?: (app: AppState) => void;
    policy?: 'strict' | 'non-strict';
    privacy?: ObservedPrivacy;
  } = {},
) {
  const app: AppState = { scrolled: 0, presses: 0, layers };
  const events: string[] = [];
  const { deps } = walker(
    [],
    scriptedJudge(() => {
      assert.ok(plan.startsWith('✓ The list is shown'));
      return { check_1: { type: 'noul', noul: 0.9 } };
    }),
  );
  deps.platform = 'ios';
  deps.videoPolicy = policy;
  deps.privacy = privacy;
  let drags = 0;
  deps.captureScreen = async (options) => {
    const mode = options?.platformPresence ? 'presence' : 'ordinary';
    events.push(mode);
    return read(app, mode, drags);
  };
  deps.scroll = async (direction, context) => {
    context!.authorize();
    events.push(direction);
    drags++;
    if (drag) drag(app);
    else app.scrolled += direction === 'down' ? 230 : -150;
    return { ok: true, proven: true };
  };
  deps.screenshot = async (name) => {
    events.push('picture');
    return name;
  };
  deps.comparisonScreenshot = async () => {
    events.push('comparison');
    return undefined;
  };
  const result = await runPlan(parsePlan(plan).blocks!, deps);
  return { result, events, drags };
}

// A changing page exhausted the native reader after a moving drag, not during the cover decision.
function incompleteAfterDrag(): Read {
  let failed = false;
  return (app, mode, drags) => {
    if (!failed && drags === 1 && mode === 'presence') {
      failed = true;
      throw new NativeSnapshotIncomplete(
        210,
        ['read=presence', 'verdict=degraded', 'retry-deadline'],
        2,
        11_430,
      );
    }
    return reading(app, mode);
  };
}

for (const direction of ['down', 'up'] as const) {
  test(`Scroll ${direction} continues after an incomplete presence read and never resumes media`, async () => {
    for (const policy of [undefined, 'strict', 'non-strict'] as const) {
      const { result, events } = await journey(
        `### List\n1. Scroll ${direction}\n### Header\n✓ "Presses: 0"`,
        incompleteAfterDrag(),
        { policy },
      );
      assert.equal(result.verdict, 'PASS');
      assert.deepEqual(events, [
        'ordinary',
        'presence',
        'ordinary',
        direction,
        'presence',
        'ordinary',
        'ordinary',
      ]);
      assert.equal(result.steps.at(-1)?.line, 4);
      assert.ok(result.steps.every((row) => !row.screenshot && !row.scrollDetail));
      assert.equal(result.videoPublication, 'unknown');
      assert.equal(Object.hasOwn(result, 'nonStrictPublication'), false);
    }
  });
}

test('a phrase before a plain Scroll keeps the privacy read but not the motion baseline', async () => {
  for (const covered of [false, true]) {
    const { result, events } = await journey(
      '✓ The list is shown\n1. Scroll down',
      incompleteAfterDrag(),
      { layers: covered ? THROUGH : [TOOLBAR] },
    );
    assert.equal(result.verdict, 'PASS');
    assert.deepEqual(events, [
      'presence',
      'picture',
      'ordinary',
      ...(covered ? ['presence', 'ordinary'] : []),
      'down',
      'presence',
      'ordinary',
    ]);
    assert.equal(result.videoPublication, 'unknown');
  }
  const clean = await journey('✓ "Presses: 0"\n1. Scroll down', reading, { layers: [TOOLBAR] });
  assert.deepEqual(clean.events, [
    'ordinary',
    'picture',
    'ordinary',
    'down',
    'ordinary',
    'picture',
  ]);
  assert.equal(clean.result.videoPublication, 'eligible');
});

test('an incomplete ordinary read after a covered Scroll still refuses the sent step', async () => {
  const { result, drags } = await journey('1. Scroll down', (app, mode, sent) => {
    if (sent && mode === 'ordinary') throw new NativeSnapshotIncomplete(210, ['read=ordinary']);
    return reading(app, mode);
  });
  assert.equal(result.verdict, 'REFUSED');
  assert.equal(result.code, 'NATIVE_SNAPSHOT_INCOMPLETE');
  assert.equal(result.refusedLineSent, true);
  assert.equal(drags, 1);
});

test('an incomplete read on a still list allows one quiet retry without restoring media', async () => {
  const { result, drags, events } = await journey('1. Scroll down', incompleteAfterDrag(), {
    drag: () => {},
  });
  assert.equal(result.verdict, 'PASS');
  assert.equal(drags, 2);
  assert.equal(result.steps.at(-1)?.scrollDetail?.status, 'no_visible_change_content_remains');
  assert.ok(!events.includes('picture'));
  assert.equal(result.videoPublication, 'unknown');
  assert.equal(Object.hasOwn(result, 'nonStrictPublication'), false);
});

test('a later privacy refusal still ends the walk without restoring media', async () => {
  const first = incompleteAfterDrag();
  const { result, events } = await journey('1. Scroll down\n2. Scroll up', (app, mode, sent) => {
    if (sent === 2 && mode === 'presence') throw new ReactCaptureIncomplete('deadline');
    return first(app, mode, sent);
  });
  assert.equal(result.verdict, 'REFUSED');
  assert.equal(result.code, 'PRIVATE_INPUT_CAPTURE_UNKNOWN');
  assert.equal(result.refusedPlanLine, 2);
  assert.ok(!events.includes('picture'));
  assert.equal(result.videoPublication, 'unknown');
});

// Loading or settling while the cover is checked must not count as a successful drag.
for (const [change, state] of [
  ['settles', { scrolled: 40 }],
  ['loads text', { firstRow: 'Loaded text' }],
  ['shifts down', { lowerBy: 20 }],
] as const) {
  test(`a list that ${change} before dispatch still warns when the drag moves nothing`, async () => {
    const reacts = change === 'settles';
    const { result, drags, events } = await journey(
      '1. Scroll down',
      (app, mode) => {
        if (mode === 'presence') Object.assign(app, state);
        return reading(app, mode);
      },
      reacts ? { layers: [{}], drag: layerTakesIt } : { drag: () => {} },
    );
    assert.equal(result.verdict, 'PASS');
    assert.equal(drags, reacts ? 1 : 2);
    assert.equal(
      result.steps.at(-1)?.scrollDetail?.status,
      reacts ? 'list_did_not_move' : 'no_visible_change_content_remains',
    );
    assert.equal(events[events.indexOf('down') - 1], 'ordinary');
  });
}

test('a secure field seen before or only during the slower post-drag read vetoes pictures and video', async () => {
  for (const policy of ['strict', 'non-strict'] as const) {
    for (const initial of [true, false]) {
      for (const next of ['', '\n✓ "Presses: 0"']) {
        const { events, result } = await journey(
          `1. Scroll down${next}`,
          (app, mode, sent) =>
            reading({ ...app, secureField: initial || (sent > 0 && mode === 'presence') }, mode),
          { policy },
        );
        assert.equal(result.verdict, 'PASS');
        assert.ok(!events.includes('picture'));
        assert.equal(result.videoPublication, 'withheld-privacy');
        assert.equal(result.nonStrictPublication, 'withheld-secret');
        assert.equal(events[events.indexOf('down') + 2], 'ordinary');
      }
    }
  }
});

test('a listed name seen only during the final slower read still withholds strict video', async () => {
  const privacy = new ObservedPrivacy();
  const name = 'Mara Sample';
  privacy.listTexts([name]);
  const { result, events } = await journey(
    '1. Scroll down',
    (app, mode, sent) =>
      reading(sent && mode === 'presence' ? { ...app, header: name } : app, mode),
    { privacy, policy: 'strict' },
  );
  assert.equal(result.verdict, 'PASS');
  assert.equal(result.videoPublication, 'withheld-privacy');
  assert.equal(result.nonStrictPublication, 'eligible');
  assert.deepEqual(events.slice(-3), ['presence', 'ordinary', 'picture']);
});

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
  const { drags, slower, result, row } = await scroll([{ ...TAGGED, rect: HIGHER }, {}], {
    drag: layerTakesIt,
    cutOff: true,
  });
  assert.deepEqual({ drags, slower }, { drags: 1, slower: 1 });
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

// The rows below hold the code to the README's exception for the empty Toolbar that iOS 27.2 lists over a page of a stack:
// it alone costs a plain Scroll no second read, and every other cover still gets one.
const coverOf = ({ nodes }: Page) => nodes.find((n) => n.identifier === 'qa-sc-cover');
const toolbarOf = ({ nodes }: Page) => nodes.find((n) => n.identifier === 'Toolbar');
const uncovered = (page: Page) => {
  page.nodes = page.nodes.filter((n) => n !== coverOf(page));
  page.reactHostEvidence.hosts.find((h: any) => h.testID === 'qa-sc-cover').testID = undefined;
};
const withoutReact = (page: Page) => {
  uncovered(page);
  page.digest = [];
  page.reactHostEvidence = undefined;
  page.coverage.react = 'unknown';
};
// React lists a header by its role only where the view is pressable.
const pressable =
  (role: string, testID = 'qa-sc-cover') =>
  (page: Page) => {
    const { hosts } = page.reactHostEvidence;
    const hostIndex = hosts.findIndex((h: any) => h.testID === testID);
    Object.assign(hosts[hostIndex], pressableHost(role));
    page.digest.push(pressableEntry(role, hostIndex, testID));
  };
const over = (page: Page, view: object) =>
  page.nodes.push({ ...toolbarOf(page), index: 9_000, ...view });
const withToolbar = (edit: (toolbar: any, page: Page) => void) => (page: Page) => {
  uncovered(page);
  edit(toolbarOf(page), page);
};
const FLOATING = {
  type: 'Button',
  identifier: undefined,
  label: 'Add',
  rect: { x: 310, y: 740, width: 56, height: 56 },
};

for (const [name, edit, installed] of [
  ['', uncovered, false],
  [' of an installed app', withoutReact, true],
] as const) {
  test(`a list under nothing but iOS's own Toolbar${name} moves with one drag and no second read`, async () => {
    const { drags, slower, result, row } = await scroll([], {
      drag: listMoves,
      installed,
      ordinary: (app) => stackPage(app, edit),
    });
    assert.deepEqual({ drags, slower }, { drags: 1, slower: 0 });
    assert.equal(result.block.outcome, 'pass');
    assert.equal(row.scrollDetail, undefined);
  });

  // iOS can leave a cover without a testID and a label out of this reading; the reading is then the plain list's.
  test(`a cover iOS does not list over a list${name} gets one drag, a marked pass and no second read`, async () => {
    const { drags, slower, result, row } = await scroll([], {
      drag: layerTakesIt,
      installed,
      ordinary: (app) => stackPage(app, edit),
    });
    assert.deepEqual({ drags, slower }, { drags: 1, slower: 0 });
    assert.equal(result.block.outcome, 'pass');
    assert.deepEqual(row.scrollDetail, { status: 'list_did_not_move', attempts: 1 });
  });
}

test("two drags that change nothing under iOS's own Toolbar say that the list goes on, without a second read", async () => {
  const { drags, slower, result, row } = await scroll([], {
    drag: () => {},
    ordinary: (app) => stackPage(app, uncovered),
  });
  assert.deepEqual({ drags, slower }, { drags: 2, slower: 0 });
  assert.equal(result.block.outcome, 'pass');
  assert.deepEqual(row.scrollDetail, { status: 'no_visible_change_content_remains', attempts: 2 });
});

const LIST = { x: 0, y: 161, width: 390, height: 683 };
const bandOf = (edit: (page: Page) => void, platform: 'ios' | 'android' = 'ios') => {
  const screen = stackPage({ scrolled: 0, presses: 0 }, edit);
  const { band, container, unproven } = plainScrollBand(screen, 'down', platform);
  return { band, list: container?.label, unproven };
};

for (const [name, edit, platform] of [
  ['a cover with a testID', () => {}],
  [
    'a cover with a label alone',
    (page) => void Object.assign(coverOf(page), { identifier: undefined, label: 'Saving' }),
  ],
  ['a pressable cover React calls a header', pressable('header')],
  ['a floating button', withToolbar((_, page) => over(page, FLOATING))],
  ['a Toolbar with a testID of its own', withToolbar((bar) => void (bar.identifier = 'qa-tools'))],
  [
    'a Toolbar that React holds too',
    withToolbar((_, page) => void (page.reactHostEvidence.hosts[0].testID = 'Toolbar')),
  ],
  [
    'a Toolbar React did not fully answer for',
    withToolbar((_, page) => void (page.reactHostEvidence.complete = false)),
  ],
  ['a Toolbar React did not answer for', withoutReact],
  [
    'a Toolbar with a text in it',
    withToolbar((bar, page) =>
      over(page, { ...FLOATING, type: 'StaticText', parentIndex: bar.index }),
    ),
  ],
  [
    'a plain view called Toolbar with a button above the list',
    withToolbar((bar, page) => {
      bar.type = 'Other';
      over(page, { ...FLOATING, parentIndex: bar.index, rect: { ...FLOATING.rect, y: 60 } });
    }),
  ],
  ["iOS's own Toolbar on Android", uncovered, 'android'],
] as [string, (page: Page) => void, 'android'?][])
  test(`a list under ${name} still gets the second read`, () => {
    assert.deepEqual(bandOf(edit, platform), { band: LIST, list: 'Row 1', unproven: true });
  });

for (const [name, edit] of [
  ['a pressable row React calls a header', pressable('header', 'qa-sc-row-3')],
  [
    'a view of its own page behind it',
    (page) => {
      const list = page.nodes.find((n) => n.type === 'ScrollView');
      const behind = { ...list, type: 'Other', identifier: 'qa-behind', index: 9_000 };
      page.nodes.splice(page.nodes.indexOf(list), 0, behind);
    },
  ],
  [
    'a bar that ends where it starts',
    (page) =>
      over(page, { type: 'Other', identifier: 'qa-bar', rect: { ...LIST, y: 111, height: 50 } }),
  ],
] as [string, (page: Page) => void][])
  test(`a list with ${name} gets no second read`, () => {
    assert.deepEqual(
      bandOf((page) => {
        uncovered(page);
        edit(page);
      }),
      { band: LIST, list: 'Row 1', unproven: undefined },
    );
  });

test('a button over the larger of two lists leaves the larger one chosen, for the second read to judge', () => {
  const twoLists = withToolbar((bar, page) => {
    const list = page.nodes.find((n) => n.type === 'ScrollView');
    const short = { ...list, index: 9_001, label: 'Short list', rect: { ...LIST, height: 300 } };
    page.nodes.splice(page.nodes.indexOf(bar), 0, short);
    over(page, FLOATING);
  });
  assert.deepEqual(bandOf(twoLists), { band: LIST, list: 'Row 1', unproven: true });
});

const footerScroll = async (layer: Layer, cutOff = false) => {
  const footer = { ...TAGGED, ...layer, rect: { x: 0, y: 774, width: 402, height: 100 } };
  const { drags, slower, row } = await scroll([footer, TOOLBAR], { drag: layerTakesIt, cutOff });
  const { status, band } = row.scrollBand!;
  return { drags, slower, status, bottom: band!.y + band!.height };
};
// Four points of clearance above the footer's top edge.
const FOOTER_CUT = { drags: 1, status: 'overlay-cut', bottom: 770 };

for (const [name, layer] of [
  ['', {}],
  [' that React calls a header', { role: 'header' }],
] as const) {
  test(`a layer with a testID${name} that takes touches is refused before any drag under iOS's Toolbar`, async () => {
    const { drags, slower, result } = await scroll([{ ...TAGGED, ...layer }, TOOLBAR], {
      drag: layerTakesIt,
    });
    assert.deepEqual({ drags, slower }, { drags: 0, slower: 1 });
    assert.equal(result.failure?.cause, 'scroll_container_unreachable');
  });

  test(`a footer with a testID${name} that takes touches is cut from the drag under iOS's Toolbar`, async () => {
    assert.deepEqual(await footerScroll(layer), { ...FOOTER_CUT, slower: 2 });
  });
}

test("a footer with a testID that takes touches is cut from the drag under iOS's Toolbar after a second read cut short", async () => {
  assert.deepEqual(await footerScroll({}, true), { ...FOOTER_CUT, slower: 1 });
});

for (const topWindow of ['listed', 'left out'] as const)
  test(`a layer with a testID that takes touches in a window over the app's, ${topWindow} in the first read, is refused before any drag under iOS's Toolbar`, async () => {
    const { drags, slower, result } = await scroll([{ ...TAGGED, topWindow }, TOOLBAR], {
      drag: layerTakesIt,
    });
    assert.deepEqual({ drags, slower }, { drags: 0, slower: 1 });
    assert.equal(result.failure?.cause, 'scroll_container_unreachable');
  });

test("an app's own view that looks like iOS's Toolbar and takes touches is refused after a second read cut short, where only React's layout knows it", async () => {
  const { drags, slower, result } = await scroll([{ ...TOOLBAR, views: 1 }], {
    drag: layerTakesIt,
    cutOff: true,
    ordinary: (app) => reading(app, 'late'),
  });
  assert.deepEqual({ drags, slower }, { drags: 0, slower: 1 });
  assert.equal(result.failure?.cause, 'scroll_container_unreachable');
});

test("a layer with a testID that takes touches is refused under iOS's Toolbar after a second read cut short", async () => {
  const { drags, slower, result } = await scroll([TAGGED, TOOLBAR], {
    drag: layerTakesIt,
    cutOff: true,
  });
  assert.deepEqual({ drags, slower }, { drags: 0, slower: 1 });
  assert.equal(result.failure?.cause, 'scroll_container_unreachable');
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
