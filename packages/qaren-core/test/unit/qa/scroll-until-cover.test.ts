// The bug: with a dialog, a sheet or a dim over a list, iOS 27.2 usually leaves the list out of its tree. A quoted
// Scroll until then dragged over the middle of the window, so on the cover: it pressed a dim closed, or reported a
// missing target.
import '../../helpers/private-tmp.ts';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join as joinPath } from 'node:path';
import { test } from 'node:test';
import { scrollDrag } from '../../../dist/handlers/device-interact.js';
import { readBlock, serializeBlock, writeBlock } from '../../../dist/qa/blocks.js';
import { parsePlan, type Block } from '../../../dist/qa/plan.js';
import { join, type ReactHostEvidence, type Screen } from '../../../dist/qa/screen.js';
import { renderReason } from '../../../dist/qa/untrusted.js';
import { scrollArgs } from '../../../dist/qa/walk.js';
import { loginBlock, runPlan, walkBlock, type WalkerDeps } from '../../../dist/qa/walker.js';
import { element, screen as screenWith, scriptedJudge, walker } from './judgment-fixtures.ts';
import {
  elementOf,
  layout,
  reading,
  recorded,
  type Frame,
  type HostFact,
  type Recorded,
  type RowFact,
} from './paint-cover-fixtures.ts';

interface Shown {
  screen: Screen;
  layout?: ReactHostEvidence;
}

const TARGET = 'profile-row-80';
const DOWN = `1. Scroll down until "${TARGET}"`;

const modelFree = scriptedJudge(() => assert.fail('a quoted line is model-free'));

type Shows = Shown | ((drags: number, ms: number) => Shown);

// An iPhone that shows [shown], and the drags the app got.
function phone(shown: Shows) {
  const { deps, rows, actions } = walker([], modelFree);
  const now = () => (typeof shown === 'function' ? shown(actions.length, deps.now()) : shown);
  deps.platform = 'ios';
  const { scroll } = deps;
  let asked: unknown[] | undefined;
  deps.scroll = async (direction, context, distance, within) => {
    const expected = asked;
    asked = undefined;
    // The iOS runner's client does this before each send: from then on the line is not walked again.
    context.authorize();
    if (expected) assert.deepEqual([direction, distance, within], expected, 'the drag asked about');
    return scroll(direction, context);
  };
  deps.captureScreen = async () => {
    await deps.sleep(100);
    return now().screen;
  };
  deps.coverReads = {
    layout: async () => {
      await deps.sleep(100);
      return now().layout;
    },
    everyView: async () => assert.fail('React alone tells what lies over the list'),
    dragStart: (...drag) => {
      asked = drag;
      return scrollDrag(scrollArgs(...drag)).coords;
    },
  };
  return { deps, rows, actions };
}

const reasonOf = (failure: { seen?: Parameters<typeof renderReason>[0] } | undefined): string =>
  failure?.seen === undefined
    ? ''
    : renderReason(failure.seen, (text) => text).split('; last observed on screen: ')[0];

// Runs one line on that iPhone.
async function walk(line: string, shown: Shows, change?: (deps: WalkerDeps) => void) {
  const { deps, rows, actions } = phone(shown);
  change?.(deps);
  const result = await walkBlock(parsePlan(line).blocks![0], deps);
  return {
    outcome: result.block.outcome,
    refusal: result.refusal?.code,
    drags: actions,
    ms: deps.now(),
    cause: result.failure?.cause,
    suggestion: result.failure?.suggestion,
    row: rows.at(-1),
    reason: reasonOf(result.failure),
  };
}

const raw = (path: string) =>
  JSON.parse(readFileSync(new URL(`../../fixtures/${path}.json`, import.meta.url), 'utf8'));
const screenOf = (a: ReturnType<typeof raw>): Screen => ({
  ...join(a.nodes, a.digest, a.front, a.coverage, a.reactHostEvidence, undefined, 'complete'),
  captureCoverage: { native: a.nativeAcquisition, react: a.coverage.react },
});

const FULL: Frame = [0, 0, 402, 874];
const PAGE: Frame = [0, 116, 402, 675];
const at = (state: Recorded, name: string): number => {
  const found = state.hosts.findIndex(([, type, testID]) => name === type || name === testID);
  assert.ok(found >= 0, `the recording has ${name}`);
  return found;
};
// Adds a view that React Native draws after the others its parent holds, unless [facts] say otherwise.
const add = (
  state: Recorded,
  parent: number,
  type: string,
  testID: string | null,
  frame: Frame,
  facts: HostFact[4] = {},
): number => {
  const beside = state.hosts.flatMap(([held, , , , { order }]) =>
    held === parent ? [order!] : [],
  );
  const order = 1 + Math.max(-1, ...beside);
  return state.hosts.push([parent, type, testID, frame, { order, ...facts }]) - 1;
};

// The recorded screen as iOS 27.2 usually lists it under a view that takes touches: only the app and its window are
// left.
async function under(state: Recorded, ...listed: RowFact[]): Promise<Shown> {
  const rows = [...state.rows.slice(0, 2), ...listed];
  return { screen: await reading({ ...state, rows }, false), layout: layout(state) };
}

// Puts the page of the list in [holder], beside a page of the same type with a list of its own. Returns that other page.
function beside(state: Recorded, holder: string, type: string, place: 0 | 1): number {
  const page = at(state, 'app-root');
  const held = state.hosts.flatMap(([parent], i) => (parent === page ? [i] : []));
  const host = add(state, page, holder, null, FULL);
  const pages = [0, 1].map((order) =>
    add(state, host, type, null, FULL, { ownLayer: true, order }),
  );
  for (const i of held) state.hosts[i][0] = pages[place];
  const other = pages[1 - place];
  add(state, other, 'RCTScrollView', 'other-list', PAGE);
  return other;
}
// iOS keeps both tabs mounted and React does not say which one shows.
function inNativeTabs(state: Recorded): Recorded {
  beside(state, 'RNSTabsHostIOS', 'RNSTabsScreenIOS', 0);
  return state;
}

const PLACES = {
  'an ordinary list': () => recorded('list'),
  'a list in native tabs': () => inNativeTabs(recorded('list')),
};
type Cover = (state: Recorded) => void;
const overScreen =
  (testID: string | null, facts?: HostFact[4]): Cover =>
  (state) => {
    add(state, at(state, 'app-root'), 'RCTView', testID, FULL, facts);
  };
// Drawn in a host that lets touches through, as an app's own layer for messages does.
const overPage: Cover = (state) => {
  const holder = state.hosts[at(state, 'RCTScrollView')][0]!;
  const layer = add(state, holder, 'RCTView', null, FULL, { pointerEvents: 'box-none' });
  add(state, layer, 'RCTView', null, PAGE);
};
// Drawn in a host without a height, as a portal's views are.
const dialog =
  (testID: string | null): Cover =>
  (state) => {
    const portal = add(state, at(state, 'app-root'), 'RCTView', null, [0, 874, 402, 0]);
    const dim = add(state, portal, 'RCTView', null, FULL, { ownLayer: true });
    const card = add(state, dim, 'RCTView', testID, [51, 317, 300, 240]);
    add(state, card, 'RCTText', testID && `${testID}-text`, [75, 341, 252, 200]);
  };
const modalIn =
  (holder: string): Cover =>
  (state) => {
    const host = add(state, at(state, holder), 'RCTModalHostView', null, FULL);
    add(state, host, 'RCTView', 'offer-card', [51, 317, 300, 240]);
  };
const modal = modalIn('app-root');
// react-native-true-sheet lays its host under everything and lets touches through it. The host stays when the sheet
// closes; the container goes.
const closedSheet: Cover = (state) => {
  const facts = { pointerEvents: 'box-none', zIndex: -9999 };
  add(state, at(state, 'app-root'), 'TrueSheetView', null, FULL, facts);
};
const nativeSheet: Cover = (state) => {
  closedSheet(state);
  add(state, at(state, 'TrueSheetView'), 'TrueSheetContainerView', null, [0, 0, 402, 437]);
};
const pageSheet: Cover = (state) => {
  const stack = at(state, 'RNSScreenStack');
  const sheet = add(state, stack, 'RNSModalScreen', null, [0, 0, 402, 812]);
  add(state, sheet, 'RCTText', 'sheet-title', [16, 24, 200, 20]);
};

const NAMELESS = 'a view without a testID at';
const MODAL = 'a React Native Modal that holds "offer-card"';
const COVERS: [string, Cover, string][] = [
  ['an untagged dim over the screen', overScreen(null), `${NAMELESS} 0,0,402,874`],
  ['an untagged dim over the page', overPage, `${NAMELESS} 0,116,402,675`],
  ['a dim hidden from VoiceOver', overScreen(null, { hidden: true }), `${NAMELESS} 0,0,402,874`],
  ['a dim with a testID', overScreen('qa-dim'), 'the view "qa-dim"'],
  ['a dialog in the same window', dialog(null), `${NAMELESS} 0,0,402,874`],
  ['a dialog with a testID in its dim', dialog('qa-dialog'), 'the view "qa-dialog"'],
  ['a React Native Modal', modal, MODAL],
  ['a native sheet', nativeSheet, 'a native sheet'],
  ['a page sheet', pageSheet, 'a screen shown over this one that holds "sheet-title"'],
  ['a Modal over a native sheet', (state) => (modal(state), nativeSheet(state)), MODAL],
];
const said = (cover: string) =>
  `SCROLL_CONTAINER_UNREACHABLE: ${cover} covers the list and takes its touches, so no drag was sent`;

for (const [place, list] of Object.entries(PLACES))
  for (const [name, cover, words] of COVERS)
    test(`${name} over ${place} gets no drag, and the failure names it`, async () => {
      const state = list();
      cover(state);
      const { row, drags, reason, cause, suggestion } = await walk(DOWN, await under(state));
      assert.deepEqual(drags, []);
      assert.equal(reason, said(words));
      assert.equal(cause, 'scroll_container_unreachable');
      assert.deepEqual([row?.outcome, row?.scrollBand], ['fail', { status: 'unreachable' }]);
      assert.match(suggestion ?? '', /close what covers the list/);
    });

test('a recorded Modal over a list gets no drag, and the failure names it in time', async () => {
  const read = (name: string) => raw(`ios-k3b-action-sheet/${name}`);
  const { drags, reason, ms } = await walk(DOWN, {
    screen: screenOf(read('tap-first-ordinary')),
    layout: read('tap-first-presence').reactHostEvidence,
  });
  assert.deepEqual(drags, []);
  assert.ok(ms <= 16_000, `gave up after ${ms} ms, not after the 15 s a cover gets to leave`);
  assert.equal(reason, said('a React Native Modal that holds "repo-actions-sheet-content"'));
});

test('a recorded Modal that the list itself renders covers that list', async () => {
  const state = recorded('modal-sheet-open');
  const { drags, reason } = await walk(DOWN, {
    screen: await reading(state, false),
    layout: layout(state),
  });
  assert.deepEqual(drags, []);
  assert.equal(reason, said('a React Native Modal that holds "sheet-card"'));
});

test('a dim in a page sheet that has a list of its own is named, not a sheet behind it', async () => {
  const state = recorded('sheet-open');
  nativeSheet(state);
  add(state, at(state, 'RNSModalScreen'), 'RCTView', 'sheet-dim', [0, 0, 402, 812]);
  const { drags, reason } = await walk(DOWN, await under(state));
  assert.deepEqual([drags, reason], [[], said('the view "sheet-dim"')]);
});

test('a dim in a native sheet that has the only list is named, not the page or the sheet', async () => {
  const state = recorded('list');
  for (const host of state.hosts) if (host[1] === 'RCTScrollView') host[1] = 'RCTView';
  nativeSheet(state);
  const sheet = at(state, 'TrueSheetContainerView');
  add(state, sheet, 'RCTScrollView', null, [0, 0, 402, 437]);
  add(state, sheet, 'RCTView', 'sheet-dim', [0, 0, 402, 437]);
  const { drags, reason } = await walk(DOWN, await under(state));
  assert.deepEqual([drags, reason], [[], said('the view "sheet-dim"')]);
});

test('a list that runs past the end of the screen is covered by a dim over the screen', async () => {
  const state = recorded('list');
  state.hosts[at(state, 'RCTScrollView')][3] = [0, 116, 402, 2_000];
  overScreen('qa-dim')(state);
  const { drags, reason } = await walk(DOWN, await under(state));
  assert.deepEqual([drags, reason], [[], said('the view "qa-dim"')]);
});

test('a sideways step names the cover, not a missing list', async () => {
  const state = recorded('list');
  modal(state);
  const { drags, reason } = await walk('1. Scroll right until "chip-9"', await under(state));
  assert.deepEqual([drags, reason], [[], said(MODAL)]);
});

// What iOS and React each say of [state], with every row of it listed.
const listing = async (state: Recorded): Promise<Required<Shown>> => ({
  screen: await reading(state, false),
  layout: layout(state),
});
// The list with nothing over it: iOS lists it again, and the selected tab outside it.
async function uncovered(change?: Cover): Promise<Shown> {
  const state = recorded('list');
  change?.(state);
  const shown = await listing(state);
  elementOf(state, shown.screen, 'tab-profile').selected = true;
  return shown;
}
const targetShown: Cover = ({ rows }) => {
  rows.find(([, , testID]) => testID === 'profile-note-3')![2] = TARGET;
};
const listGone: Cover = ({ rows }) => {
  rows.find(([, type]) => type === 'ScrollView')![1] = 'Other';
};
const LEAVES: [string, Cover | undefined, Cover, unknown[]][] = [
  ['shows the target: no drag', targetShown, targetShown, ['pass', undefined, []]],
  ['shows the list: a drag', undefined, targetShown, ['pass', undefined, ['scroll down']]],
  [
    'shows the list, and the drag opens another page: a refusal',
    undefined,
    listGone,
    ['fail', 'SCROLL_NAVIGATED', ['scroll down']],
  ],
];
for (const [name, first, dragged, expected] of LEAVES)
  test(`a cover that leaves by itself ${name}`, async () => {
    const state = recorded('list');
    overScreen('loading')(state);
    const covered = await under(state);
    const [open, after] = [await uncovered(first), await uncovered(dragged)];
    const { outcome, refusal, drags } = await walk(DOWN, (sent, ms) =>
      sent ? after : ms < 5_000 ? covered : open,
    );
    assert.deepEqual([outcome, refusal, drags], expected);
  });

// A read that tells nothing is no sign that the cover left: the drag would press it closed.
const UNTOLD: Record<
  string,
  (read: ReactHostEvidence, state: Recorded) => ReactHostEvidence | undefined
> = {
  'React does not answer': () => undefined,
  'React leaves views out': (read) => ({ ...read, complete: false }),
  "the cover's place among the views is unknown": (read, state) => {
    delete read.hosts[at(state, 'qa-dim')].order;
    return read;
  },
  "the list's place among the views is unknown": (read, state) => {
    // It holds the list. The list itself is alone in its layer, so its place needs no order.
    delete read.hosts[at(state, 'RNSScreenContentWrapper')].order;
    return read;
  },
  'the list has no frame': (read, state) => {
    delete read.typography!.nodes[at(state, 'RCTScrollView')].rect;
    return read;
  },
  'the cover has no frame': (read, state) => {
    delete read.typography!.nodes[at(state, 'qa-dim')].rect;
    return read;
  },
};
for (const [name, lose] of Object.entries(UNTOLD))
  test(`a cover that the step has named still gets no drag when ${name}`, async () => {
    const state = recorded('list');
    overScreen('qa-dim')(state);
    const covered = await under(state);
    const untold = { ...covered, layout: lose(structuredClone(covered.layout!), state) };
    const { drags, reason, ms } = await walk(DOWN, (_, ms) => (ms < 2_000 ? covered : untold));
    assert.deepEqual([drags, reason], [[], said('the view "qa-dim"')]);
    assert.ok(ms <= 16_000, `gave up after ${ms} ms, not after the 15 s a cover gets to leave`);
  });

test('a cover that React shows gone gets the drags, also where iOS still lists no list', async () => {
  const state = recorded('list');
  const open = await under(state);
  overScreen('loading')(state);
  const covered = await under(state);
  const { drags, cause } = await walk(DOWN, (_, ms) => (ms < 5_000 ? covered : open));
  assert.deepEqual([drags.length, cause], [6, 'scroll_target_absent']);
});

test('a second cover gets 15 s of its own to leave', async () => {
  const state = recorded('list');
  const open = await under(state);
  overScreen('loading')(state);
  const covered = await under(state);
  const shown = await uncovered(targetShown);
  const { outcome, drags } = await walk(DOWN, (sent, ms) => {
    if (sent) return ms < 26_000 ? covered : shown;
    return ms < 13_000 ? covered : open;
  });
  assert.deepEqual([outcome, drags], ['pass', ['scroll down']]);
});

test("a dim is named also while Expo's floating button for the development menu shows", async () => {
  const state = recorded('list');
  overScreen('qa-dim')(state);
  const shown = await under(state);
  shown.screen.front = 'dev-fab';
  const { drags, reason } = await walk(DOWN, shown);
  assert.deepEqual([drags, reason], [[], said('the view "qa-dim"')]);
});

test('a dim over text that nothing places is named: no recovery may press it closed', async () => {
  const state = recorded('list');
  overScreen('qa-dim')(state);
  const shown = await under(state);
  shown.screen.unresolvedText = [TARGET];
  const { drags, reason } = await walk(DOWN, shown);
  assert.deepEqual([drags, reason], [[], said('the view "qa-dim"')]);
});

test('a target described in words still gets the drags', async () => {
  const state = recorded('list');
  dialog('qa-dialog')(state);
  const shown = await under(state, [1, 'Button', 'qa-close', [75, 480, 252, 44]]);
  // The model reads only what is proven visible.
  shown.screen.coverage = { native: 'complete', react: 'complete' };
  for (const element of shown.screen.elements)
    element.semantic = {
      ...element.semantic!,
      visibility: 'visible',
      nativePresence: {
        kind: element.kind,
        labelSource: 'direct',
        structural: element.kind !== 'button',
      },
    };
  const { drags } = await walk('1. Scroll down until the last row', shown, (deps) => {
    deps.judge = scriptedJudge((questions) =>
      Object.fromEntries(Object.keys(questions).map((id) => [id, { type: 'noul', noul: 0.01 }])),
    );
  });
  assert.equal(drags.length, 6);
});

// The bug: under a view that draws nothing iOS keeps listing the list, so no read asked what takes the drag. A Pressable
// that closes a menu got the drag and closed it.
const CLEAR = { ownLayer: true } as const;
const menu: Cover = (state) => {
  overScreen(null, CLEAR)(state);
  const card = add(state, at(state, 'app-root'), 'RCTView', null, [206, 120, 180, 84]);
  add(state, card, 'RCTText', null, [222, 136, 148, 20]);
};
const SEEN_THROUGH: [string, Cover, string][] = [
  ['a clear view over the screen', overScreen(null, CLEAR), `${NAMELESS} 0,0,402,874`],
  ['a clear view behind a small menu', menu, `${NAMELESS} 0,0,402,874`],
  ['a clear view with a testID', overScreen('qa-clear'), 'the view "qa-clear"'],
  [
    'a clear view on a page opened from another list',
    (state) => {
      const page = 1 + beside(state, 'RNSScreenStack', 'RNSScreen', 1);
      add(state, page, 'RCTView', null, FULL, CLEAR);
    },
    `${NAMELESS} 0,0,402,874`,
  ],
  ['a React Native Modal', modal, MODAL],
  ['a React Native Modal that the list renders', modalIn('RCTScrollContentView'), MODAL],
  [
    'a React Native Modal that an animated view renders',
    (state) => {
      add(state, at(state, 'app-root'), 'RCTView', 'offers', FULL, { fade: 'unknown' });
      modalIn('offers')(state);
    },
    MODAL,
  ],
];
for (const [name, cover, words] of SEEN_THROUGH)
  test(`${name} over a list that iOS still lists gets no drag, and the failure names it`, async () => {
    const { row, drags, reason, cause, ms } = await walk(DOWN, await uncovered(cover));
    assert.deepEqual(drags, []);
    assert.deepEqual([reason, cause], [said(words), 'scroll_container_unreachable']);
    assert.deepEqual([row?.outcome, row?.scrollBand], ['fail', { status: 'unreachable' }]);
    assert.ok(ms <= 16_000, `gave up after ${ms} ms, not after the 15 s a cover gets to leave`);
  });

test('a clear view gets no drag also when iOS lists the target further down in the list', async () => {
  const shown = await uncovered((state) => {
    menu(state);
    const list = state.rows.findIndex(([, type]) => type === 'ScrollView');
    state.rows.push([list, 'StaticText', 'far-row', [16, 1500, 300, 20]]);
  });
  const { drags, reason } = await walk('1. Scroll down until "far-row"', shown);
  assert.deepEqual([drags, reason], [[], said(`${NAMELESS} 0,0,402,874`)]);
});

const SMALL: Frame = [151, 400, 100, 100];
// A tall row of cards in the page that scrolls, under [cover] in that same page. The drag moves the page.
const nested =
  (cover: Cover): Cover =>
  (state) => {
    const frame: Frame = [0, 300, 402, 300];
    const list = state.rows.findIndex(([, type]) => type === 'ScrollView');
    state.rows.push([list, 'ScrollView', 'cards', frame]);
    add(state, at(state, 'RCTScrollContentView'), 'RCTScrollView', 'cards', frame);
    cover(state);
  };
const coveredTab: Cover = (state) => {
  const other = beside(state, 'RNSTabsHostIOS', 'RNSTabsScreenIOS', 0);
  add(state, other, 'RCTView', 'other-clear', FULL, CLEAR);
};
const SCROLLED_TODAY: Record<string, Cover> = {
  'with nothing over it': () => {},
  'under a small view on its middle': (state) => {
    add(state, at(state, 'app-root'), 'RCTView', null, SMALL, CLEAR);
  },
  'under a view that lets touches through': overScreen('tint', { pointerEvents: 'none' }),
  // React Native mounts no view for it, so there is none to take a touch.
  'under a view that only places what it holds': overScreen(null),
  'under a view faded out': overScreen('spinner', { ...CLEAR, fade: 'out' }),
  'under a view in one that is faded out': (state) => {
    overScreen('spinner', { ...CLEAR, fade: 'out' })(state);
    add(state, at(state, 'spinner'), 'RCTView', 'spinner-dim', FULL, CLEAR);
  },
  'under a view that Reanimated may have faded out': overScreen(null, {
    ...CLEAR,
    fade: 'unknown',
  }),
  'in a page that scrolls, under a clear view of that page': nested((state) => {
    const page = at(state, 'RCTScrollContentView');
    add(state, page, 'RCTView', null, [0, 300, 402, 300], CLEAR);
  }),
  'under a native view with touch rules of its own': (state) => {
    add(state, at(state, 'app-root'), 'PortalHostView', null, FULL);
  },
  'beside a tab that does not show, whose list is covered': coveredTab,
  'where React has no frame for it, beside such a tab': (state) => {
    coveredTab(state);
    state.hosts[at(state, 'RCTScrollView')][3] = null;
  },
  'on a page opened from one whose list is covered': (state) => {
    const other = beside(state, 'RNSScreenStack', 'RNSScreen', 1);
    add(state, other, 'RCTView', 'other-clear', FULL, CLEAR);
  },
};
for (const [name, change] of Object.entries(SCROLLED_TODAY))
  test(`a list that iOS lists ${name} gets its six drags`, async () => {
    const { drags, cause } = await walk(DOWN, await uncovered(change));
    assert.deepEqual([drags.length, cause], [6, 'scroll_target_absent']);
  });

// The list runs to the end of the screen, where no drag may start: this one starts at 201,767.
async function toTheEnd(change: Cover): Promise<Shown> {
  const state = recorded('list');
  const end: Frame = [0, 116, 402, 758];
  state.hosts[at(state, 'RCTScrollView')][3] = end;
  state.rows.find(([, type]) => type === 'ScrollView')![3] = end;
  // Without the floating button and the tab bar, which cut the drag short.
  state.rows.length = 1 + state.rows.findLastIndex(([, , id]) => id?.startsWith('profile-note-'));
  change(state);
  return listing(state);
}
for (const [place, top, height, drags] of [
  ['on the point where the drag starts', 740, 50, 0],
  ['under that point, over the last rows', 780, 94, 6],
] as const)
  test(`a clear bar ${place}: ${drags} drags`, async () => {
    const shown = await toTheEnd((state) => {
      add(state, at(state, 'app-root'), 'RCTView', null, [0, top, 402, height], CLEAR);
    });
    assert.equal((await walk(DOWN, shown)).drags.length, drags);
  });

// What a later read of the same covered screen may lose.
const LOST: Record<string, (shown: Shown, state: Recorded) => Promise<void> | void> = {
  'what React shows': (shown) => {
    delete shown.layout;
  },
  "the view's frame": ({ layout }, state) => {
    delete layout!.typography!.nodes[state.hosts.length - 1].rect;
  },
  "the list's frame in React": ({ layout }, state) => {
    delete layout!.typography!.nodes[at(state, 'RCTScrollView')].rect;
  },
  "the list's place among the views": ({ layout }, state) => {
    delete layout!.hosts[at(state, 'RNSScreenContentWrapper')].order;
  },
  'where React has the list': ({ layout }, state) => {
    layout!.typography!.nodes[at(state, 'RCTScrollView')].rect!.y += 40;
  },
  "the list's frame in iOS": async (shown, state) => {
    const rows = structuredClone(state.rows);
    rows.find(([, type]) => type === 'ScrollView')![3] = null;
    shown.screen = await reading({ ...state, rows }, false);
  },
};
// [covered] shows for 2 s and then [less], which tells less: no drag until the view leaves after 6 s and [open] shows.
async function holds(covered: Shown, less: Shown, open: Shown, view: string): Promise<void> {
  const held = await walk(DOWN, (_, ms) => (ms < 2_000 ? covered : less));
  assert.deepEqual([held.drags, held.reason], [[], said(view)]);
  let first = 0;
  const left = await walk(
    DOWN,
    (_, ms) => (ms < 2_000 ? covered : ms < 6_000 ? less : open),
    (deps) => {
      const { scroll } = deps;
      deps.scroll = async (...drag) => {
        first ||= deps.now();
        return scroll(...drag);
      };
    },
  );
  assert.deepEqual([left.drags.length, left.cause], [6, 'scroll_target_absent']);
  assert.ok(first >= 6_000, `the first drag went out at ${first} ms`);
}
for (const [name, lose] of Object.entries(LOST))
  test(`a clear view that the step has named holds the drag while a read does not tell ${name}`, async () => {
    const state = recorded('list');
    overScreen(null, CLEAR)(state);
    const covered = await listing(state);
    const less = { ...covered, layout: structuredClone(covered.layout) };
    await lose(less, state);
    await holds(covered, less, await uncovered(), `${NAMELESS} 0,0,402,874`);
  });

test('a clear view that the step has named holds the drag while a view of unknown opacity lies over the list', async () => {
  const doubtful = await uncovered(overScreen(null, { ...CLEAR, fade: 'unknown' }));
  const covered = await uncovered(overScreen(null, CLEAR));
  await holds(covered, doubtful, await uncovered(), `${NAMELESS} 0,0,402,874`);
});

// Such a view gets the drag, which may scroll it. Under a view in doubt it does not say that the named view left.
for (const [name, lower] of [
  [
    'a view with a web page',
    (state) => {
      add(state, at(state, 'app-root'), 'RCTView', 'web-card', FULL, CLEAR);
      add(state, at(state, 'web-card'), 'RNCWebView', null, [0, 600, 402, 100]);
    },
  ],
  [
    'a view of a page that scrolls',
    SCROLLED_TODAY['in a page that scrolls, under a clear view of that page'],
  ],
] as [string, Cover][])
  test(`a named view that a read no longer tells to be opaque holds the drag over ${name}`, async () => {
    const loading = (facts: HostFact[4]): Promise<Shown> =>
      uncovered((state) => {
        lower(state);
        overScreen('loading', { ...CLEAR, ...facts })(state);
      });
    const [covered, doubtful] = [await loading({}), await loading({ fade: 'unknown' })];
    await holds(covered, doubtful, await uncovered(), 'the view "loading"');
    assert.equal((await walk(DOWN, await loading({ pointerEvents: 'none' }))).drags.length, 6);
  });

// The bug: a web page drawn over a clear view got no drag, though the web page is what the drag scrolls.
for (const [name, web] of [
  [
    'a web page',
    (state) => {
      add(state, at(state, 'app-root'), 'RNCWebView', null, FULL);
    },
  ],
  [
    'a web page in a view of unknown opacity',
    (state) => {
      add(state, at(state, 'app-root'), 'RCTView', 'article', FULL, { ...CLEAR, fade: 'unknown' });
      add(state, at(state, 'article'), 'RNCWebView', null, FULL);
    },
  ],
] as [string, Cover][])
  test(`${name} over a clear view gets its drags, and says nothing of a view that the step has named`, async () => {
    const shown = await uncovered((state) => {
      overScreen(null, CLEAR)(state);
      web(state);
    });
    assert.equal((await walk(DOWN, shown)).drags.length, 6);
    const covered = await uncovered(overScreen('loading', CLEAR));
    await holds(covered, shown, await uncovered(), 'the view "loading"');
  });

// The bug: the step named the clear view behind a web page that was loading. iOS then listed the target in that page, so
// in no list, and the step asked no more: it gave up after 15 s, also when the clear view was gone.
const namedView = overScreen('loading', CLEAR);
const all =
  (...covers: Cover[]): Cover =>
  (state) =>
    covers.forEach((cover) => cover(state));
// Without a list the drag starts at 201,542, or at 201,332 for a target above.
const LOADED: Frame = [0, 400, 402, 474];
const LOWER: Frame = [0, 600, 402, 274];
const webPage =
  (frame: Frame, targetY = 2_000, around: HostFact[4] = {}, own: HostFact[4] = {}): Cover =>
  (state) => {
    const fading: HostFact[4] = { ...CLEAR, fade: 'unknown', ...around };
    const panel = add(state, at(state, 'app-root'), 'RCTView', 'group', frame, fading);
    add(state, panel, 'RNCWebView', null, frame, own);
    const page = state.rows.push([1, 'WebView', null, frame]) - 1;
    state.rows.push([page, 'StaticText', TARGET, [20, targetY, 90, 21]]);
  };
const pageOver = (frame: Frame, targetY?: number) =>
  uncovered(all(namedView, webPage(frame, targetY)));
for (const [name, behind] of [
  ['over the clear view that the step has named', namedView],
  ['once the clear view that the step has named is gone', () => {}],
] as [string, Cover][])
  test(`a web page gets the drag for a target in it ${name}`, async () => {
    const page = (targetY: number) => uncovered(all(behind, webPage(LOADED, targetY)));
    const [covered, loaded] = [await uncovered(namedView), await page(2_000)];
    const scrolled = await page(600);
    const { outcome, drags } = await walk(DOWN, (sent, ms) =>
      sent ? scrolled : ms < 2_000 ? covered : loaded,
    );
    assert.deepEqual([outcome, drags], ['pass', ['scroll down']]);
  });

test('a web page over a named view gets a drag down and one up, each after a read of its own', async () => {
  const tall: Frame = [0, 200, 402, 674];
  const pages = [await pageOver(tall), await pageOver(tall, -300), await pageOver(tall, 600)];
  const covered = await uncovered(namedView);
  const { outcome, drags } = await walk(
    DOWN,
    (sent, ms) => (ms < 2_000 ? covered : pages[sent]),
    (deps) => {
      const { scroll, coverReads } = deps;
      let read = false;
      deps.coverReads = {
        ...coverReads!,
        layout: (...asked) => {
          read = true;
          return coverReads!.layout(...asked);
        },
      };
      deps.scroll = (...drag) => {
        assert.ok(read, 'React was read since the last drag');
        read = false;
        return scroll(...drag);
      };
    },
  );
  assert.deepEqual([outcome, drags], ['pass', ['scroll down', 'scroll up']]);
});

// The view "group" is one element to iOS, which lists nothing of what it holds.
const inGroup = (shown: Shown): Shown => {
  const { hosts, typography } = shown.layout!;
  const node = typography!.nodes[hosts.findIndex(({ testID }) => testID === 'group')];
  node.accessibility = { ...node.accessibility!, accessible: 'true' };
  return shown;
};
// None of these reads proves that the drag starts on a web page that it scrolls.
const NO_PAGE: [string, Cover, ((shown: Shown) => void)?][] = [
  ['it lies over that page', all(webPage(LOADED), namedView)],
  ['it takes the touch beside that page', all(namedView, webPage(LOWER))],
  [
    'a view around that page keeps each touch for itself',
    all(namedView, webPage(LOADED, 2_000, { pointerEvents: 'box-only' })),
  ],
  [
    'the view around that page is faded out',
    all(namedView, webPage(LOADED, 2_000, { fade: 'out' })),
  ],
  ['that page is in an accessible group', all(namedView, webPage(LOADED)), inGroup],
  [
    'only a web page in an accessible group is where the drag starts',
    (state) => {
      const group = [0, 400, 402, 200] as Frame;
      namedView(state);
      add(state, at(state, 'app-root'), 'RCTView', 'group', group, CLEAR);
      add(state, at(state, 'group'), 'RNCWebView', null, group);
      webPage(LOWER)(state);
    },
    inGroup,
  ],
  [
    'only a web page in another tab is where the drag starts',
    (state) => {
      all(namedView, webPage(LOWER))(state);
      add(state, beside(state, 'RNSTabsHostIOS', 'RNSTabsScreenIOS', 0), 'RNCWebView', null, FULL);
    },
  ],
  [
    'that page lets each touch through',
    all(namedView, webPage(LOADED, 2_000, {}, { pointerEvents: 'none' })),
  ],
  [
    'nothing takes a touch where the drag starts',
    (state) => {
      const root = at(state, 'app-root');
      for (const [parent, , , , facts] of state.hosts)
        if (parent === root) facts.pointerEvents = 'none';
      webPage(LOADED, 2_000, {}, { pointerEvents: 'none' })(state);
    },
  ],
  [
    'a view that may draw something lies over that page',
    all(namedView, webPage(LOADED), overScreen(null)),
  ],
  [
    'a view of unknown opacity lies over that page',
    all(namedView, webPage(LOADED), overScreen(null, { ...CLEAR, fade: 'unknown' })),
  ],
  [
    'a read loses the frame of that page',
    all(namedView, webPage(LOADED)),
    ({ layout }) => {
      const { nodes } = layout!.typography!;
      delete nodes.find(({ hostType }) => hostType === 'RNCWebView')!.rect;
    },
  ],
  [
    'a read loses the frame of another view on the screen',
    all(namedView, webPage(LOADED), overScreen('note', CLEAR)),
    ({ layout }) => {
      delete layout!.typography!.nodes.at(-1)!.rect;
    },
  ],
  [
    'React does not answer',
    all(namedView, webPage(LOADED)),
    (shown) => {
      delete shown.layout;
    },
  ],
];
for (const [name, view, change] of NO_PAGE)
  test(`a clear view that the step has named holds the drag for a target in a web page while ${name}`, async () => {
    const shown = await uncovered(view);
    change?.(shown);
    await holds(await uncovered(namedView), shown, await uncovered(), 'the view "loading"');
  });

// The bug: one drag on the web page made the step forget the clear view, so the next one could land on that view.
const STILL_NAMED =
  /^SCROLL_CONTAINER_UNREACHABLE: the view "loading" covers the list .* so no (?:further )?drag was sent$/;
for (const [name, later, expires] of [
  ['begins lower after a drag', () => pageOver(LOWER)],
  ['begins lower after a drag that expired before it was sent', () => pageOver(LOWER), true],
  ['has passed the target, so that the next drag starts above it', () => pageOver(LOADED, -300)],
  [
    'was dragged and React no longer answers',
    async () => ({ screen: (await pageOver(LOADED)).screen }),
  ],
] as [string, () => Promise<Shown>, true?][])
  test(`a clear view that the step has named gets no drag once the web page ${name}`, async () => {
    const [covered, loaded, moved] = [
      await uncovered(namedView),
      await pageOver(LOADED),
      await later(),
    ];
    let expired = false;
    const { drags, reason } = await walk(
      DOWN,
      (sent, ms) => (sent || expired ? moved : ms < 2_000 ? covered : loaded),
      (deps) => {
        const { scroll } = deps;
        deps.scroll = async (...drag) => {
          if (expires && !expired) {
            expired = true;
            await deps.sleep(20_000);
          }
          return scroll(...drag);
        };
      },
    );
    assert.deepEqual(drags, expires ? [] : ['scroll down']);
    assert.match(reason, STILL_NAMED);
  });

// The bug: a system prompt that opened just before the drag on the web page started the step again. The step had then
// forgotten the clear view, so a drag for a web page that began lower landed on that view.
const PROMPT: Screen = {
  ...screenWith([
    element('@title', 'Notifications', { kind: 'text' }),
    element('@allow', 'Allow'),
    element('@deny', 'Don’t Allow'),
  ]),
  front: 'dialog',
};
for (const [name, frame, sent, words] of [
  ['gets no drag once the web page begins lower', LOWER, [], said('the view "loading"')],
  ['lets the drag go while the web page stays', LOADED, ['scroll down'], ''],
] as [string, Frame, string[], string][])
  test(`a clear view that the step has named ${name} after a late system prompt`, async () => {
    const [covered, loaded, later, scrolled] = [
      await uncovered(namedView),
      await pageOver(LOADED),
      await pageOver(frame),
      await pageOver(LOADED, 600),
    ];
    let prompt: 'to come' | 'open' | 'declined' = 'to come';
    const { outcome, drags, reason } = await walk(
      DOWN,
      (actions, ms) => {
        if (prompt === 'open') return { screen: PROMPT };
        if (prompt === 'declined') return actions > 1 ? scrolled : later;
        return ms < 2_000 ? covered : loaded;
      },
      (deps) => {
        const { scroll, dialog } = deps;
        deps.hideDevMenu = async () => ({ ok: true, proven: true, executed: false });
        deps.scroll = async (...drag) => {
          if (prompt !== 'to come') return scroll(...drag);
          drag[1].authorize();
          prompt = 'open';
          return {
            ok: false,
            proven: false,
            mutation: 'none',
            error: 'SYSTEM_ALERT_INTERRUPTION: a system prompt opened over the app',
          };
        };
        deps.dialog = async (action, context) => {
          context.authorize();
          prompt = 'declined';
          return dialog(action, context);
        };
      },
    );
    assert.deepEqual([drags, reason], [['dialog dismiss', ...sent], words]);
    assert.equal(outcome, sent.length ? 'pass' : 'fail');
  });

test('a clear view that the step has named gets 15 s of its own to leave after a drag on a web page', async () => {
  const [covered, loaded] = [await uncovered(namedView), await pageOver(LOADED)];
  const [lower, scrolled] = [await pageOver(LOWER), await pageOver(LOADED, 600)];
  const { outcome, drags } = await walk(DOWN, (sent, ms) => {
    if (sent) return ms < 26_000 ? lower : scrolled;
    return ms < 13_000 ? covered : loaded;
  });
  assert.deepEqual([outcome, drags], ['pass', ['scroll down']]);
});

test('a named view that lets a drag on the list go still gets none for a target in a web page', async () => {
  const upper: Cover = (state) => {
    add(state, at(state, 'app-root'), 'RCTView', 'loading', [0, 0, 402, 600], CLEAR);
  };
  const [covered, moved] = [await uncovered(namedView), await uncovered(upper)];
  const opened = await uncovered(all(upper, webPage(LOWER)));
  const { drags, reason } = await walk(DOWN, (sent, ms) =>
    sent ? opened : ms < 2_000 ? covered : moved,
  );
  assert.deepEqual(drags, ['scroll down']);
  assert.match(reason, STILL_NAMED);
});

test('a list gets its later drags once the named view has left, also when React no longer answers', async () => {
  const [covered, open] = [await uncovered(namedView), await uncovered()];
  const { drags, cause } = await walk(DOWN, (sent, ms) =>
    sent ? { screen: open.screen } : ms < 2_000 ? covered : open,
  );
  assert.deepEqual([drags.length, cause], [6, 'scroll_target_absent']);
});

// iOS may leave the list out once a web page is open over it.
for (const [name, frame, sent] of [
  ['holds the drag for a target in a web page beside it', LOWER, []],
  ['lets the drag go for a target in a web page over it', LOADED, ['scroll down']],
] as [string, Frame, string[]][])
  test(`a clear view that the step has named ${name} when iOS no longer lists the list`, async () => {
    const page = async (targetY: number): Promise<Shown> => {
      const state = recorded('list');
      all(namedView, webPage(frame))(state);
      const text: RowFact = [2, 'StaticText', TARGET, [20, targetY, 90, 21]];
      return under(state, [1, 'WebView', null, frame], text);
    };
    const [covered, loaded] = [await uncovered(namedView), await page(2_000)];
    const scrolled = await page(620);
    const { drags, reason } = await walk(DOWN, (drag, ms) =>
      drag ? scrolled : ms < 2_000 ? covered : loaded,
    );
    assert.deepEqual([drags, reason], [sent, sent.length ? '' : said('the view "loading"')]);
  });

test('a clear view named on a list that iOS drops and lists again holds the drag while React does not answer', async () => {
  const state = recorded('list');
  namedView(state);
  const [covered, dropped] = [await uncovered(namedView), await under(state)];
  const { drags, reason } = await walk(DOWN, (_, ms) =>
    ms < 2_000 ? covered : ms < 4_000 ? dropped : { screen: covered.screen },
  );
  assert.deepEqual([drags, reason], [[], said('the view "loading"')]);
});

// The drag for the list lands on the named view, or on the web page that opened in it.
for (const [name, frame, sent] of [
  ['at its top holds the drag', [0, 60, 402, 200], 0],
  ['where the drag starts gets the drags', FULL, 6],
] as [string, Frame, number][])
  test(`a clear view that the step has named, with a web page ${name}`, async () => {
    const covered = await uncovered(namedView);
    const loaded = await uncovered((state) => {
      namedView(state);
      add(state, at(state, 'loading'), 'RNCWebView', null, frame);
    });
    const { drags, reason } = await walk(DOWN, (_, ms) => (ms < 2_000 ? covered : loaded));
    assert.equal(drags.length, sent);
    if (!sent) assert.equal(reason, said('the view "loading"'));
  });

test('a React Native Modal that the list renders holds the drag while a read loses its frames', async () => {
  const state = recorded('list');
  modalIn('RCTScrollContentView')(state);
  const covered = await listing(state);
  const less = { ...covered, layout: structuredClone(covered.layout) };
  for (const node of less.layout.typography!.nodes.slice(at(state, 'RCTModalHostView')))
    delete node.rect;
  await holds(covered, less, await uncovered(), MODAL);
});

// An app whose window starts 20 points down the screen: iOS counts from the screen, React from the window.
const lowered = async (change: Cover): Promise<Shown> => {
  const state = recorded('list');
  change(state);
  const rows = state.rows.map(([parent, type, testID, [x, y, ...size], value], i): RowFact => {
    const frame: Frame = i ? [x, y + 20, ...size] : [x, y, ...size];
    return [parent, type, testID, frame, value];
  });
  return { ...(await listing(state)), screen: await reading({ ...state, rows }, false) };
};

test('a clear view gets no drag in a window that starts lower than the screen', async () => {
  const { drags, reason } = await walk(DOWN, await lowered(overScreen(null, CLEAR)));
  assert.deepEqual([drags, reason], [[], said(`${NAMELESS} 0,0,402,874`)]);
  assert.equal((await walk(DOWN, await lowered(() => {}))).drags.length, 6);
});

// Only the testID that iOS and React share tells which of two lists at one place shows.
const tabLists =
  (cover: Cover, ...ids: string[]): Cover =>
  (state) => {
    inNativeTabs(state);
    cover(state);
    ids.forEach((id, i) => {
      if (i === 0) state.rows.find(([, type]) => type === 'ScrollView')![2] = id;
      const lists = state.hosts.filter(([, type]) => type === 'RCTScrollView');
      lists[i][2] = id;
    });
  };
const clearOnPage: Cover = (state) => {
  add(state, state.hosts[at(state, 'RCTScrollView')][0]!, 'RCTView', null, PAGE, CLEAR);
};
// The app says that a text on the screen has no width or no height. Such a text takes no touch.
const besideEmptyText = (shown: Shown): Shown => {
  Object.assign(shown.layout!.typography!, { complete: false, zeroSizeOnly: true });
  return shown;
};
test('a cover beside a text without a size gets no drag, whether iOS lists the list or not', async () => {
  const state = recorded('list');
  overScreen('qa-dim')(state);
  for (const [shown, view] of [
    [await under(state), 'the view "qa-dim"'],
    [await uncovered(menu), `${NAMELESS} 0,0,402,874`],
  ] as const) {
    const { drags, reason } = await walk(DOWN, besideEmptyText(shown));
    assert.deepEqual([drags, reason], [[], said(view)]);
  }
});
test('a list beside a text without a size gets its drags', async () => {
  const { drags, cause } = await walk(DOWN, besideEmptyText(await uncovered()));
  assert.deepEqual([drags.length, cause], [6, 'scroll_target_absent']);
});

// iOS lists the two scroll bars of a pager over the list on its page, which leaves that list too little room for a drag.
// With the target in that list the step has no drag to send; before iOS lists the target it drags the pager.
async function onPage(listed: boolean | 'pager only', cover: Cover = () => {}): Promise<Shown> {
  const state = recorded('list');
  // The pager takes the row of the list, and every row from there on moves down by one.
  const pager = state.rows.findIndex(([, type]) => type === 'ScrollView');
  const holder = state.rows[pager][0];
  for (const row of state.rows) if (row[0]! >= pager) row[0]! += 1;
  state.rows.splice(pager, 0, [holder, 'ScrollView', 'pager', PAGE]);
  state.rows[pager + 1][0] = pager;
  if (listed === true) state.rows.push([pager + 1, 'StaticText', TARGET, [16, 1500, 300, 20]]);
  if (listed === 'pager only') state.rows[pager + 1][1] = 'Other';
  const upright = state.rows.push([pager, 'Other', null, [369, 116, 30, 613]]) - 1;
  const level = state.rows.push([pager, 'Other', null, [0, 758, 402, 30]]) - 1;
  const list = at(state, 'RCTScrollView');
  const host = add(state, state.hosts[list][0]!, 'RCTScrollView', 'pager', PAGE);
  state.hosts[list][0] = add(state, host, 'RCTScrollContentView', null, [0, 116, 804, 675]);
  cover(state);
  const bars = {
    [upright]: 'Vertical scroll bar, 1 page',
    [level]: 'Horizontal scroll bar, 2 pages',
  };
  return { screen: await reading(state, false, bars), layout: layout(state) };
}
// Sends no drag that the iPhone has no room for, as the handler of a scroll does.
const refuseSmallBand = (deps: WalkerDeps) => {
  const { scroll } = deps;
  deps.scroll = async (...sent) =>
    scrollDrag(scrollArgs(sent[0], sent[2], sent[3])).coords
      ? scroll(...sent)
      : { ok: false, mutation: 'none', error: 'SCROLL_BAND_TOO_SMALL' };
};
for (const [listed, name] of [
  [true, 'whose target iOS lists'],
  [false, 'whose target iOS does not list yet'],
  ['pager only', 'that iOS leaves out while it lists the pager'],
] as const)
  test(`a clear view on the page of a pager, over a list ${name}, gets no drag and is named`, async () => {
    const { drags, reason } = await walk(DOWN, await onPage(listed, clearOnPage), refuseSmallBand);
    assert.deepEqual([drags, reason], [[], said(`${NAMELESS} 0,116,402,675`)]);
  });
test('a clear view on the page of a pager is named also when a read has no frame of another view on the screen', async () => {
  const shown = await onPage(true, (state) => {
    clearOnPage(state);
    add(state, at(state, 'app-root'), 'RCTView', 'toast', [16, 800, 370, 48]);
  });
  delete shown.layout!.typography!.nodes.at(-1)!.rect;
  const { drags, reason } = await walk(DOWN, shown, refuseSmallBand);
  assert.deepEqual([drags, reason], [[], said(`${NAMELESS} 0,116,402,675`)]);
});
for (const name of ['the list', 'what the list holds', 'what the pager holds'])
  test(`a clear view on the page of a pager still holds the drag when a read loses the frame of ${name}`, async () => {
    const covered = await onPage(false, clearOnPage);
    const less = { ...covered, layout: structuredClone(covered.layout!) };
    const { hosts, typography } = less.layout;
    const { nodes } = typography!;
    const lists = nodes.flatMap(({ hostType }, i) => (hostType === 'RCTScrollView' ? [i] : []));
    const pager = lists.find((i) => hosts[i].testID === 'pager');
    const list = lists.find((i) => i !== pager);
    const holder = name === 'what the pager holds' ? pager : list;
    for (const node of name === 'the list' ? [nodes[list!]] : nodes)
      if (name === 'the list' || node.parentHostIndex === holder) delete node.rect;
    const { drags, reason } = await walk(DOWN, (_, ms) => (ms < 2_000 ? covered : less));
    assert.deepEqual([drags, reason], [[], said(`${NAMELESS} 0,116,402,675`)]);
  });
// iOS lists a native pager alone. The list on its page starts under a header, so at another frame than the pager's.
const INSET: Frame = [0, 156, 402, 635];
const inNativePager =
  (rows: number, cover: (state: Recorded, page: number) => void): Cover =>
  (state) => {
    const list = at(state, 'RCTScrollView');
    const pager = add(state, state.hosts[list][0]!, 'RNCViewPager', null, PAGE);
    const page = add(state, pager, 'RCTView', null, PAGE, CLEAR);
    state.hosts[list][0] = page;
    state.hosts[list][3] = INSET;
    state.hosts[at(state, 'RCTScrollContentView')][3] = [0, 156, 402, rows];
    cover(state, page);
  };
for (const [name, rows, cover, view, drags] of [
  ['a clear view over the list', 2_000, INSET, '0,156,402,635', 0],
  ['a clear view over the screen', 2_000, FULL, '0,0,402,874', 0],
  ['a clear view over the screen, whose list is short', 600, FULL, '0,0,402,874', 0],
  ['nothing over the list', 2_000, undefined, '', 6],
  ['a clear view over the header alone', 2_000, [0, 116, 402, 40], '', 6],
] as const)
  test(`a native pager with ${name}, lower on its page than the pager: ${drags} drags`, async () => {
    const shown = await uncovered(
      inNativePager(rows, (state, page) => {
        if (cover)
          add(
            state,
            cover === FULL ? at(state, 'app-root') : page,
            'RCTView',
            null,
            [...cover],
            CLEAR,
          );
      }),
    );
    const walked = await walk(DOWN, shown);
    assert.equal(walked.drags.length, drags);
    if (!drags) assert.equal(walked.reason, said(`${NAMELESS} ${view}`));
  });

// A long list that the listed one holds, where the drag starts: in what [holder] adds to the page.
const longListIn =
  (holder: (state: Recorded) => number, frame = INSET): Cover =>
  (state) => {
    const inner = add(state, holder(state), 'RCTScrollView', null, frame);
    add(state, inner, 'RCTScrollContentView', null, [0, frame[1], 402, 2_000]);
  };
// The testID that iOS and React share tells the pager from what else stands at its frame.
const namedPager =
  (rows: number, cover: (state: Recorded, page: number) => void): Cover =>
  (state) => {
    inNativePager(rows, cover)(state);
    state.rows.find(([, type]) => type === 'ScrollView')![2] = 'pages';
    state.hosts[at(state, 'RNCViewPager')][2] = 'pages';
  };
const clearInset = (state: Recorded, page: number) => {
  add(state, page, 'RCTView', null, INSET, CLEAR);
};
const groupAt = (state: Recorded, page: number, frame: Frame) => {
  const group = add(state, page, 'RCTView', 'group', PAGE, CLEAR);
  longListIn(() => group, frame)(state);
};
const OTHER_TAB: Cover = (state) => {
  inNativeTabs(state);
};
const GROUP_IN_OTHER_TAB: Cover = (state) => {
  const other = beside(state, 'RNSTabsHostIOS', 'RNSTabsScreenIOS', 0);
  state.hosts.pop();
  groupAt(state, other, PAGE);
};
for (const [name, pager, elsewhere, other] of [
  ['a pager', namedPager, 'the list', OTHER_TAB],
  ['a pager', namedPager, 'a group', GROUP_IN_OTHER_TAB],
  ['a pager without a testID', inNativePager, 'a group', GROUP_IN_OTHER_TAB],
] as const)
  test(`what covers the list on the page of ${name} is named beside ${elsewhere} of another tab at the same frame, and holds the drag until it leaves`, async () => {
    const shown = async (cover: typeof clearInset) => {
      const read = await uncovered((state) => {
        pager(2_000, cover)(state);
        other(state);
      });
      return elsewhere === 'a group' ? inGroup(read) : read;
    };
    const [covered, open] = [await shown(clearInset), await shown(() => {})];
    await holds(covered, covered, open, `${NAMELESS} 0,156,402,635`);
    assert.equal((await walk(DOWN, open)).drags.length, 6);
  });
// An overlay over the screen, such as a spinner, that leaves. What the page of the pager then shows takes the drags.
for (const [name, page, view] of [
  [
    'a short list at its own frame',
    (state) => {
      state.hosts[at(state, 'RCTScrollView')][3] = PAGE;
    },
    PAGE,
  ],
  ['a short list under a header', () => {}, INSET],
  [
    'a long list in an accessible group',
    (state, at_) => {
      state.hosts[at(state, 'RCTScrollView')][1] = 'RCTView';
      groupAt(state, at_, INSET);
    },
    undefined,
  ],
  [
    'a list of a kind that QaReN does not know',
    (state) => {
      state.hosts[at(state, 'RCTScrollView')][1] = 'SomeNativeList';
    },
    undefined,
  ],
  [
    'a web page',
    (state, at_) => {
      state.hosts[at(state, 'RCTScrollView')][1] = 'RCTView';
      add(state, at_, 'RNCWebView', null, INSET);
    },
    undefined,
  ],
] as [string, (state: Recorded, page: number) => void, Frame | undefined][])
  test(`a pager whose page has ${name} gets its drags once a clear view over the screen has left`, async () => {
    const shown = async (over: (state: Recorded, page: number) => void) => {
      const read = await uncovered(
        namedPager(600, (state, held) => {
          page(state, held);
          over(state, held);
        }),
      );
      return name.includes('group') ? inGroup(read) : read;
    };
    const covered = await shown((state) => overScreen(null, CLEAR)(state));
    await holds(covered, covered, await shown(() => {}), `${NAMELESS} 0,0,402,874`);
    if (!view) return;
    const own = await shown((state, held) => {
      add(state, held, 'RCTView', null, view, CLEAR);
    });
    const { drags, reason } = await walk(DOWN, own);
    assert.deepEqual([drags, reason], [[], said(`${NAMELESS} ${view}`)]);
  });
test('a React Native Modal that the list renders is named also when it holds a long list of its own', async () => {
  const shown = await uncovered((state) => {
    modalIn('RCTScrollContentView')(state);
    longListIn(() => at(state, 'offer-card'))(state);
  });
  const { drags, reason } = await walk(DOWN, shown);
  assert.deepEqual([drags, reason], [[], said(MODAL)]);
});
for (const [place, frame] of [
  ['at its place', PAGE],
  ['lower down', INSET],
] as const)
  test(`a clear view over a list is named also when an accessible group of that list holds a long one ${place}`, async () => {
    const shown = async (cover: Cover) => {
      const read = await uncovered((state) => {
        const group = add(
          state,
          at(state, 'RCTScrollContentView'),
          'RCTView',
          'group',
          PAGE,
          CLEAR,
        );
        longListIn(() => group, frame)(state);
        cover(state);
      });
      return inGroup(read);
    };
    const { drags, reason } = await walk(DOWN, await shown(overScreen(null, CLEAR)));
    assert.deepEqual([drags, reason], [[], said(`${NAMELESS} 0,0,402,874`)]);
    assert.equal((await walk(DOWN, await shown(() => {}))).drags.length, 6);
  });
test('a pager whose page holds an accessible group with a long list, too, names what covers the other list', async () => {
  const shown = await onPage(false, (state) => {
    const page = state.hosts.findIndex(([parent]) => parent === at(state, 'pager'));
    const group = add(state, page, 'RCTView', 'group', PAGE, CLEAR);
    longListIn(() => group)(state);
    add(state, page, 'RCTView', null, PAGE, CLEAR);
  });
  const { drags, reason } = await walk(DOWN, inGroup(shown), refuseSmallBand);
  assert.deepEqual([drags, reason], [[], said(`${NAMELESS} 0,116,402,675`)]);
});
test('a short list on the page of a pager is not taken for a cover of the list on the next page', async () => {
  const shown = await onPage(false, (state) => {
    const [first, pager] = [at(state, 'RCTScrollView'), at(state, 'pager')];
    const content = state.hosts.findIndex(([parent]) => parent === first);
    state.hosts[content][3] = [0, 116, 402, 640];
    add(state, content, 'RCTView', 'card', [0, 116, 402, 640], CLEAR);
    const pages = state.hosts.findIndex(([parent]) => parent === pager);
    const next = add(state, pages, 'RCTScrollView', 'next', [402, 116, 402, 675]);
    add(state, next, 'RCTScrollContentView', null, [402, 116, 402, 2_000]);
  });
  assert.equal((await walk(DOWN, shown, refuseSmallBand)).drags.length, 6);
});
test('a page no longer than the screen, with a clear view over its row of cards, gets its drags', async () => {
  // iOS can scroll such a page by the room it keeps for a header or a tab bar, which React does not report.
  const shown = await uncovered((state) => {
    state.hosts[at(state, 'RCTScrollContentView')][3] = [0, 116, 402, 640];
    const page = at(state, 'RCTScrollContentView');
    add(state, page, 'RCTScrollView', 'cards', [0, 300, 402, 456]);
    add(state, page, 'RCTView', null, [0, 300, 402, 456], CLEAR);
  });
  assert.equal((await walk(DOWN, shown)).drags.length, 6);
});
test('a list on the page of a pager with nothing over it is dragged, or refused at once for its size', async () => {
  const open = await walk(DOWN, await onPage(false), refuseSmallBand);
  assert.deepEqual([open.drags.length, open.cause], [6, 'scroll_target_absent']);
  const small = await walk(DOWN, await onPage(true), refuseSmallBand);
  assert.deepEqual(small.drags, []);
  assert.match(small.reason, /^SCROLL_BAND_TOO_SMALL/);
  assert.ok(small.ms < 5_000, `gave up after ${small.ms} ms`);
});

test('a covered list in a tab is told from the list of another tab by its testID', async () => {
  const { drags, reason } = await walk(DOWN, await uncovered(tabLists(clearOnPage, 'notes')));
  assert.deepEqual([drags, reason], [[], said(`${NAMELESS} 0,116,402,675`)]);
});
test('a clear view that the step has named holds the drag when the list of another tab takes the testID', async () => {
  const [covered, less] = [tabLists(clearOnPage, 'notes'), tabLists(clearOnPage, 'notes', 'notes')];
  const open = tabLists(() => {}, 'notes', 'notes');
  await holds(
    await uncovered(covered),
    await uncovered(less),
    await uncovered(open),
    `${NAMELESS} 0,116,402,675`,
  );
});
// The bug: a web page over the list of one tab said that the named view had left, whatever lay over the list of the other.
for (const [web, view] of [
  [0, 'the view "card-1"'],
  [1, 'the view "loading"'],
] as const)
  test(`a view that the step has named holds the drag when a web page lies over the list of tab ${web} alone`, async () => {
    const cards: Cover = (state) => {
      inNativeTabs(state);
      const pages = state.hosts.flatMap(([, type], i) => (type === 'RNSTabsScreenIOS' ? [i] : []));
      for (const [tab, page] of pages.entries()) {
        const card = add(state, page, 'RCTView', `card-${tab}`, PAGE, CLEAR);
        if (tab === web) add(state, card, 'RNCWebView', null, [0, 600, 402, 100]);
      }
    };
    const covered = await uncovered(overScreen('loading', CLEAR));
    await holds(covered, await uncovered(cards), await uncovered(), view);
  });
for (const [name, ids] of [
  ['without a testID', []],
  ['with one testID for both lists', ['notes', 'notes']],
] as const)
  test(`a list in a tab gets its drags while the list of another tab may be the one that shows, ${name}`, async () => {
    assert.equal(
      (await walk(DOWN, await uncovered(tabLists(clearOnPage, ...ids)))).drags.length,
      6,
    );
  });

// A row of chips in the list, as iOS and React place it. The last chip lies beyond its right edge.
const CHIP = 'chip-far';
const chips =
  (cover: Cover = () => {}, moved = 0): Cover =>
  (state) => {
    const row: Frame = [0, 300, 402, 48];
    const list = state.rows.findIndex(([, type]) => type === 'ScrollView');
    const native = state.rows.push([list, 'ScrollView', null, row]) - 1;
    const react = add(state, at(state, 'RCTScrollContentView'), 'RCTScrollView', null, row);
    const content = add(state, react, 'RCTScrollContentView', null, [-moved, 300, 700, 48], CLEAR);
    for (const [id, x] of [
      ['chip-near', 16],
      [CHIP, 560],
    ] as const) {
      const frame: Frame = [x - moved, 308, 100, 32];
      state.rows.push([native, 'Button', id, frame]);
      add(state, content, 'RCTView', id, frame, CLEAR);
    }
    cover(state);
  };
const RIGHT = `1. Scroll right until "${CHIP}"`;

for (const line of [RIGHT, `1. Swipe left until "${CHIP}"`])
  test(`a clear view over a row of chips that iOS lists gets no sideways drag: ${line}`, async () => {
    const shown = await uncovered(chips(overScreen(null, CLEAR)));
    const { row, drags, reason, cause } = await walk(line, shown);
    assert.deepEqual([drags, reason], [[], said(`${NAMELESS} 0,0,402,874`)]);
    assert.deepEqual(
      [cause, row?.scrollBand],
      ['scroll_container_unreachable', { status: 'unreachable' }],
    );
  });

// The bug: the drag started on a word of a small menu, and nothing told of the clear view under it, which takes the
// drag if the word does not.
for (const [name, type, facts] of [
  ['a text', 'RCTText', {}],
  ['a view of unknown opacity', 'RCTView', { ownLayer: true, fade: 'unknown' }],
] as const)
  test(`a clear view gets no drag through ${name} of a small menu over it`, async () => {
    const menu =
      (under: Cover): Cover =>
      (state) => {
        under(state);
        const box = add(state, at(state, 'app-root'), 'RCTView', null, [206, 280, 180, 87]);
        add(state, box, type, null, [222, 300, 148, 48], facts);
      };
    const { drags, reason } = await walk(
      RIGHT,
      await uncovered(chips(menu(overScreen(null, CLEAR)))),
    );
    assert.deepEqual([drags, reason], [[], said(`${NAMELESS} 0,0,402,874`)]);
    assert.equal((await walk(RIGHT, await uncovered(chips(menu(() => {}))))).drags.length, 6);
  });

// The bug: each look under a text went through the whole screen again, and 300 texts at one point took half a second.
test('a clear view under many texts at one point is named, with no more work on the rest of the screen', async () => {
  const work = async (count: number): Promise<number> => {
    const shown = await uncovered(
      chips((state) => {
        menu(state);
        for (let i = 0; i < count; i++)
          add(state, at(state, 'app-root'), 'RCTText', null, [222, 300, 148, 48]);
      }),
    );
    let reads = 0;
    // A row far from the drag and not around it.
    const row = shown.layout!.hosts.findIndex(({ testID }) => testID === 'profile-note-3');
    const { pointerEvents } = shown.layout!.hosts[row];
    Object.defineProperty(shown.layout!.hosts[row], 'pointerEvents', {
      enumerable: true,
      get: () => (reads++, pointerEvents),
    });
    const { drags, reason } = await walk(RIGHT, shown);
    assert.deepEqual([drags, reason], [[], said(`${NAMELESS} 0,0,402,874`)]);
    return reads;
  };
  const once = await work(1);
  assert.ok(once > 0, 'the row is read');
  assert.equal(await work(300), once);
});

test('a row of chips with nothing over it, or once a clear view has left, scrolls sideways to its chip', async () => {
  const [rest, moved] = [await uncovered(chips()), await uncovered(chips(undefined, 400))];
  const covered = await uncovered(chips(overScreen(null, CLEAR)));
  for (const shown of [
    (sent: number) => (sent ? moved : rest),
    (sent: number, ms: number) => (sent ? moved : ms < 5_000 ? covered : rest),
  ]) {
    const { outcome, drags } = await walk(RIGHT, shown);
    assert.deepEqual([outcome, drags], ['pass', ['scroll right']]);
  }
});

test('a clear view beside the row, or on the list around it, does not stop a sideways drag', async () => {
  const over = await uncovered(chips(overScreen(null, CLEAR)));
  const beside = await uncovered(
    chips((state) => {
      add(state, at(state, 'app-root'), 'RCTView', null, [0, 400, 402, 300], CLEAR);
    }),
  );
  const moved = await uncovered(chips(undefined, 400));
  assert.equal((await walk(RIGHT, over)).drags.length, 0);
  const { outcome, drags } = await walk(RIGHT, (sent) => (sent ? moved : beside));
  assert.deepEqual([outcome, drags], ['pass', ['scroll right']]);
});

// A pager takes a sideways drag wherever on its page it starts, and iOS lists it at the frame of the list on that page.
for (const testID of [null, 'pages'])
  test(`a pager ${testID ? 'with' : 'without'} a testID turns its page under a clear view on that page`, async () => {
    const pages = async (turned: boolean): Promise<Shown> => {
      const state = recorded('list');
      const list = state.rows.findIndex(([, type]) => type === 'ScrollView');
      const page = at(state, 'RCTScrollView');
      const pager = add(state, state.hosts[page][0]!, 'RNCViewPager', null, PAGE);
      state.hosts[page][0] = add(state, pager, 'RCTView', null, PAGE, CLEAR);
      add(state, state.hosts[page][0]!, 'RCTView', null, PAGE, CLEAR);
      [state.hosts[pager][2], state.rows[list][2]] = [testID, testID];
      // Only the pager is left in what iOS lists, with a view on each page.
      state.rows.length = list + 1;
      for (const [id, x] of [
        ['page-one', turned ? -402 : 0],
        ['page-two', turned ? 0 : 402],
      ] as const)
        state.rows.push([list, 'StaticText', id, [x, 116, 402, 675]]);
      return listing(state);
    };
    const [first, second] = [await pages(false), await pages(true)];
    const { outcome, drags } = await walk('1. Scroll right until "page-two"', (sent) =>
      sent ? second : first,
    );
    assert.deepEqual([outcome, drags], ['pass', ['scroll right']]);
  });

test('a dim that left gets the drag as soon as iOS lists the list again, also when React does not answer', async () => {
  const state = recorded('list');
  overScreen('loading')(state);
  const covered = await under(state);
  const { screen } = await uncovered();
  const shown = await uncovered(targetShown);
  const { outcome, drags, ms } = await walk(DOWN, (sent, ms) =>
    sent ? shown : ms < 5_000 ? covered : { screen },
  );
  assert.deepEqual([outcome, drags], ['pass', ['scroll down']]);
  assert.ok(ms < 8_000, `passed after ${ms} ms`);
});

test('a dim over a list on Android still gets the drags', async () => {
  const state = recorded('list');
  overScreen('qa-dim')(state);
  const { drags } = await walk(DOWN, await under(state), (deps) => {
    deps.platform = 'android';
  });
  assert.equal(drags.length, 6);
});

test('a cover that React could tell only after a drag stops the next drag', async () => {
  const state = recorded('list');
  overScreen('qa-dim')(state);
  const covered = await under(state);
  const { drags, reason } = await walk(DOWN, (sent) =>
    sent ? covered : { screen: covered.screen },
  );
  assert.deepEqual(drags, ['scroll down']);
  assert.match(reason, /the view "qa-dim" covers the list .* so no further drag was sent$/);
});

// The target may be further down in the cover, as on a screen where the step has named none.
test('a cover named while iOS lists no list gets the drags once iOS lists the target', async () => {
  const state = recorded('list');
  dialog('qa-dialog')(state);
  const covered = await under(state);
  const shown = await under(state, [1, 'Other', TARGET, [75, 900, 252, 20]]);
  const { drags } = await walk(DOWN, (_, ms) => (ms < 2_000 ? covered : shown));
  assert.equal(drags.length, 6);
});

// Screens where iOS lists no list either, and nothing tells that a view covers one or that a drag on it is lost.
const STILL_DRAGGED: Record<string, (state: Recorded) => Promise<Shown> | Shown> = {
  'a recorded page without a list, over the page that has one': () => {
    const read = raw('ios-drawn-sheet/S4-line13-obs30-platform-presence');
    return { screen: screenOf(read), layout: read.reactHostEvidence };
  },
  'a window that lets touches through': (state) => {
    const facts = { pointerEvents: 'none' };
    const layer = add(state, at(state, 'app-root'), 'RNSFullWindowOverlay', null, FULL, facts);
    add(state, layer, 'RCTView', 'clear', FULL);
    return under(state);
  },
  'a short list over a picture': (state) => {
    const picture = state.hosts[at(state, 'RCTScrollView')];
    picture[1] = 'RCTImageView';
    add(state, picture[0]!, 'RCTScrollView', 'short-list', PAGE);
    return under(state);
  },
  'an empty window for messages': (state) => {
    add(state, at(state, 'app-root'), 'RNSFullWindowOverlay', 'messages', FULL);
    return under(state);
  },
  'a closed native sheet': (state) => {
    closedSheet(state);
    return under(state);
  },
  'a page with a list, shown over a page sheet': (state) => {
    pageSheet(state);
    const stack = at(state, 'RNSScreenStack');
    const page = state.hosts.find(([parent]) => parent === stack)!;
    [page[4].order, state.hosts[at(state, 'RNSModalScreen')][4].order] = [1, 0];
    return under(state);
  },
  'a folded panel, whose rows are cut off': (state) => {
    const facts = { clips: true, ownLayer: true } as const;
    const panel = add(state, at(state, 'app-root'), 'RCTView', null, [0, 116, 402, 0], facts);
    add(state, panel, 'RCTView', 'panel-rows', PAGE);
    return under(state);
  },
  'a second list that ends above this one': (state) => {
    state.hosts[at(state, 'RCTScrollView')][3] = [0, 500, 402, 291];
    const above = add(state, at(state, 'app-root'), 'RCTScrollView', null, [0, 116, 402, 384]);
    add(state, above, 'RCTView', 'long-rows', [0, 116, 402, 2_000]);
    return under(state);
  },
  'a list in a folded panel': (state) => {
    const list = state.hosts[at(state, 'RCTScrollView')];
    list[0] = add(state, list[0]!, 'RCTView', null, [0, 116, 402, 0], { clips: true });
    add(state, at(state, 'app-root'), 'RCTView', 'page-text', PAGE);
    return under(state);
  },
  'a view over a list in an accessible group, which iOS never lists': async (state) => {
    overScreen('faded')(state);
    const shown = await under(state);
    const group = shown.layout!.typography!.nodes[at(state, 'app-root')];
    group.accessibility = { ...group.accessibility!, accessible: 'true' };
    return shown;
  },
  'a dialog with the target further down in it': (state) => {
    dialog('qa-dialog')(state);
    return under(state, [1, 'Other', TARGET, [75, 900, 252, 20]]);
  },
  'a dialog with a web page': (state) => {
    dialog('qa-dialog')(state);
    add(state, at(state, 'qa-dialog'), 'RNCWebView', null, [51, 361, 300, 196]);
    return under(state);
  },
  'a dim, when React does not answer': async (state) => {
    overScreen('qa-dim')(state);
    return { screen: (await under(state)).screen };
  },
  'a dim, when React leaves views out': async (state) => {
    overScreen('qa-dim')(state);
    const shown = await under(state);
    shown.layout!.complete = false;
    return shown;
  },
};
for (const [name, shown] of Object.entries(STILL_DRAGGED))
  test(`${name}: the six drags still go out`, async () => {
    const { drags, cause } = await walk(DOWN, await shown(recorded('list')));
    assert.equal(drags.length, 6);
    assert.equal(cause, 'scroll_target_absent');
  });

// The bug: a saved step whose stored testID was not on the screen ended the run with that miss. The cover was not
// named, and the line was not walked again from the plan's words.
const SAVED = '1. Scroll down until "Last profile"';
const SAVED_ID = '1. Scroll down until "profile-row-old"';
const APP = { appId: 'com.example.app', platform: 'ios' as const };
function savedStep(line = SAVED): { block: Block; yaml: string } {
  const [block] = parsePlan(line).blocks!;
  const saved = serializeBlock(
    block,
    [
      {
        block: block.slug,
        line: 1,
        text: block.items[0].raw,
        attempt: 1,
        kind: 'step',
        resolvedBy: 'exact',
        t: 0,
        outcome: 'pass',
        selector: { id: 'profile-row-old' },
      },
    ],
    APP,
  );
  assert.ok('yaml' in saved, JSON.stringify(saved));
  return { block, yaml: saved.yaml };
}
async function replay(shown: Shows, line?: string, change?: (deps: WalkerDeps) => void) {
  const appRoot = mkdtempSync(joinPath(tmpdir(), 'scroll-until-cover-'));
  try {
    mkdirSync(joinPath(appRoot, '.qaren'));
    const { block, yaml } = savedStep(line);
    writeBlock(appRoot, block.slug, yaml);
    const { deps, actions } = phone(shown);
    change?.(deps);
    const { verdict, path, steps, failure } = await runPlan([block], deps, [], { ...APP, appRoot });
    return {
      drags: actions,
      ms: deps.now(),
      path,
      rows: steps.map(({ outcome }) => outcome),
      verdict,
      cause: failure?.cause,
      reason: reasonOf(failure),
    };
  } finally {
    rmSync(appRoot, { recursive: true, force: true });
  }
}
async function dimmed(...listed: RowFact[]): Promise<Shown> {
  const state = recorded('list');
  overScreen('qa-dim')(state);
  return under(state, ...listed);
}

for (const [name, after] of [
  ['stays', dimmed],
  // The first walk of the line has given this cover its 15 s.
  ['leaves only when the line is walked again', () => uncovered(targetShown)],
] as const)
  test(`a saved step with a changed testID names a cover that ${name}, without a drag`, async () => {
    const [covered, later] = [await dimmed(), await after()];
    const { drags, reason, cause, rows, path, ms } = await replay(
      (_, ms) => (ms < 15_200 ? covered : later),
      SAVED_ID,
    );
    assert.deepEqual([drags, reason], [[], said('the view "qa-dim"')]);
    assert.equal(cause, 'scroll_container_unreachable');
    assert.deepEqual([rows, path], [['retry', 'fail'], 'replay→walk@1']);
    assert.ok(ms <= 16_500, `gave up after ${ms} ms, not after the 15 s a cover gets to leave`);
  });

test('a saved step that is walked again still knows the clear view that it named before its drag expired', async () => {
  const [covered, open, lower] = [
    await uncovered(namedView),
    await uncovered(),
    await pageOver(LOWER),
  ];
  let expired = false;
  const { drags, reason, path } = await replay(
    (_, ms) => (expired ? lower : ms < 2_000 ? covered : open),
    SAVED_ID,
    (deps) => {
      const { scroll } = deps;
      deps.scroll = async (...drag) => {
        // Past the whole time of the step, so that nothing is left but to walk its line again.
        if (!expired) await deps.sleep(66_000);
        expired = true;
        return scroll(...drag);
      };
    },
  );
  assert.deepEqual([drags, reason], [[], said('the view "loading"')]);
  assert.equal(path, 'replay→walk@1');
});

test("a saved step with a changed testID passes on the plan's words on the cover, without a drag", async () => {
  const shown = await dimmed([1, 'StaticText', 'qa-dim-text', [75, 341, 252, 20]]);
  shown.screen.elements.find(({ testID }) => testID === 'qa-dim-text')!.label = 'Last profile';
  shown.screen.visibleText.push('Last profile');
  const { drags, verdict, path } = await replay(shown);
  assert.deepEqual([drags, verdict, path], [[], 'PASS', 'replay']);
});

test('a saved step with a changed testID names a cover that comes after its drag', async () => {
  const open = await under(recorded('list'));
  const covered = await dimmed();
  const { drags, reason, rows } = await replay((sent) => (sent ? covered : open));
  assert.deepEqual([drags, rows], [['scroll down'], ['fail']]);
  assert.match(reason, /the view "qa-dim" covers the list .* so no further drag was sent$/);
});

test('a saved login step with a changed testID names the cover: no line of it is walked again', async () => {
  const { block, yaml } = savedStep();
  const stored = readBlock(yaml);
  assert.ok(!('invalid' in stored));
  const { deps, actions } = phone(await dimmed());
  const { failure } = await walkBlock(loginBlock(block.slug, stored), deps);
  assert.deepEqual([actions, reasonOf(failure)], [[], said('the view "qa-dim"')]);
});
