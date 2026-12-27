// On iOS a Wait passed on an element that another view hid, and the run did not say so. These are the answers behind the
// note such a Wait now gets, on screens recorded on the simulator.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  paintCover,
  targetEvidence,
  waitCover,
  type PaintCover,
} from '../../../dist/qa/resolve.js';
import type { Element, Screen } from '../../../dist/qa/screen.js';
import {
  elementOf,
  keyboardClosed,
  layout,
  reading,
  recorded,
  titleOf,
  type Frame,
  type Recorded,
} from './paint-cover-fixtures.ts';

const NOTE = 'profile-note-0';
type Pick = (state: Recorded, screen: Screen) => Element;
const byID =
  (testID: string): Pick =>
  (state, screen) =>
    elementOf(state, screen, testID);

// Both steps on one screen: React's layout beside an ordinary reading, then a reading of every view.
async function steps(state: Recorded, pick: Pick = byID(NOTE)): Promise<[PaintCover, PaintCover]> {
  const [ordinary, every] = [await reading(state, false), await reading(state, true)];
  return [
    paintCover(pick(state, ordinary), ordinary, layout(state)),
    paintCover(pick(state, every), every),
  ];
}

const middle = ([x, y, width, height]: Frame): [number, number] => [x + width / 2, y + height / 2];
const holds = ([x, y, width, height]: Frame, [px, py]: [number, number]): boolean =>
  px >= x && px < x + width && py >= y && py < y + height;

for (const [name, layoutOnly, everyView] of [
  ['milk-and-bread', 'clear', 'clear'],
  ['own-icon', 'clear', 'clear'],
  ['held-by-view', 'clear', 'clear'],
  ['faded-toast', 'look', 'clear'],
  ['folded-panel', 'look', 'clear'],
  ['plain-cover', 'look', 'suspect'],
  ['through-cover', 'look', 'suspect'],
  ['image-cover', 'look', 'suspect'],
  ['raised-in-static', 'look', 'suspect'],
  // Nothing here says that a view paints nothing, so an open note under a see-through one is noted too.
  ['clear-layer', 'look', 'suspect'],
  ['low-note', 'look', 'suspect'],
] as const) {
  const state = recorded(name);
  test(`${state.state}: ${layoutOnly} by the layout, ${everyView} with every view`, async () => {
    assert.deepEqual(await steps(state), [layoutOnly, everyView]);
  });
}

// The recorded tab buttons have this shape: two React views of one frame, which iOS lists as one row.
test('a cover of two React views with one frame is noted, though iOS lists it once', async () => {
  const state = recorded('plain-cover');
  const cover = state.hosts.findIndex(([, , testID]) => testID === NOTE) + 1;
  const frame = state.hosts[cover][3]!;
  assert.ok(holds(frame, middle(state.hosts[cover - 1][3]!)), 'the view drawn over the note');
  state.hosts.push([cover, 'RCTView', null, [...frame], { order: 0 }]);
  assert.deepEqual(await steps(state), ['look', 'suspect']);
});

// The bug: a passed Wait on an open note was named as covered by content that its folded panel cuts off.
test('a view that its parent cuts off beside the note is no cover', async () => {
  const state = recorded('plain-cover');
  const cover = state.hosts.findIndex(([, , testID]) => testID === NOTE) + 1;
  const [parent, , , [x, y, width], facts] = state.hosts[cover] as [
    number,
    string,
    null,
    Frame,
    object,
  ];
  const panel = state.hosts.push([parent, 'RCTView', null, [x, y, width, 4], { ...facts }]) - 1;
  state.hosts[cover][0] = panel;
  assert.deepEqual(await steps(state), ['look', 'suspect'], 'content that runs out of its parent');
  state.hosts[panel][4].clips = true;
  assert.deepEqual(await steps(state), ['clear', 'clear']);
});

test('the title of a navigation bar, which React does not list, is judged by the view that holds it', async () => {
  assert.deepEqual(await steps(recorded('milk-and-bread'), titleOf), ['clear', 'clear']);
});

test('an element React does not place, nor anything that holds it, is unchecked', async () => {
  const state = recorded('milk-and-bread');
  const title = state.rows.findIndex(
    ([parent, type]) => type === 'StaticText' && state.rows[parent!][1] === 'NavigationBar',
  );
  state.rows[title][0] = 0;
  assert.deepEqual(await steps(state, byRow(title)), ['look', 'unchecked']);
});
function byRow(index: number): Pick {
  return (_, screen) => screen.elements.find((e) => e.ref === `@${index}`)!;
}

// The recorded list, its top 44 pt given to a header the app draws before it, and scrolled up by [by]. No recording holds
// such a screen.
const HEADER: Frame = [0, 116, 402, 44];
const TITLE: Frame = [16, 127, 160, 22];
function scrolledUnderHeader(by: number): { state: Recorded; title: number; scroll: number } {
  const state = recorded('list');
  const inside = (rows: readonly (readonly [number | null, ...unknown[]])[], top: number) => {
    const held = (i: number | null): boolean => i !== null && (i === top || held(rows[i][0]));
    return rows.flatMap(([parent], i) => (held(parent) ? [i] : []));
  };
  const scroll = state.hosts.findIndex(([, type]) => type === 'RCTScrollView');
  const list = state.rows.findIndex(([, type]) => type === 'ScrollView');
  for (const [facts, top] of [
    [state.hosts, scroll],
    [state.rows, list],
  ] as const) {
    for (const i of inside(facts, top)) if (facts[i][3]) facts[i][3][1] += HEADER[3] - by;
    const frame = facts[top][3]!;
    frame[1] += HEADER[3];
    frame[3] -= HEADER[3];
  }
  state.hosts[scroll][4].order = 1;
  state.hosts.push([state.hosts[scroll][0], 'RCTView', 'header', HEADER, { order: 0 }]);
  state.hosts.push([state.hosts.length - 1, 'RCTText', null, TITLE, { order: 0 }]);
  state.rows.push([state.rows[list][0], 'Other', 'header', HEADER]);
  state.rows.push([state.rows.length - 1, 'StaticText', null, TITLE]);
  if (by > 0)
    assert.ok(
      inside(state.hosts, scroll).some((i) => {
        const [, , testID, frame] = state.hosts[i];
        return testID && frame && holds(frame, middle(TITLE));
      }),
      `a button of the list lies where the title is, scrolled by ${by}`,
    );
  return { state, title: state.rows.length - 1, scroll };
}

test('a header is clear of the list that scrolls under it', async () => {
  for (const by of [0, 260, 290]) {
    const { state, title } = scrolledUnderHeader(by);
    assert.deepEqual(await steps(state, byRow(title)), ['clear', 'clear'], `title, by ${by}`);
    assert.deepEqual(await steps(state, byID('header')), ['clear', 'clear'], `header, by ${by}`);
  }
});

test('what a plain view holds past its own frame may lie over a header', async () => {
  const { state, title, scroll } = scrolledUnderHeader(260);
  state.hosts[scroll][1] = 'RCTView';
  assert.equal((await steps(state, byRow(title)))[0], 'look');
});

// A last child of the root over the whole window, and what it holds. No recording holds one over the note.
function overWindow(type: string, toast?: Frame): Recorded {
  const state = recorded('milk-and-bread');
  const root = state.hosts.length;
  state.hosts.push([0, type, null, [...state.app], { order: 9 }]);
  state.rows.push([1, 'Other', null, [...state.app]]);
  if (toast) {
    state.hosts.push([root, 'RCTView', null, toast, { order: 0 }]);
    state.rows.push([state.rows.length - 1, 'Other', null, toast]);
  }
  return state;
}

for (const type of ['RNSFullWindowOverlay', 'RCTView'])
  test(`an empty ${type} over the whole window hides nothing, and what it holds does`, async () => {
    const empty = overWindow(type);
    assert.deepEqual(await steps(empty), ['clear', 'clear']);
    assert.deepEqual(await steps(empty, titleOf), ['clear', 'clear']);
    const toast: Frame = [16, 62, 370, 40];
    const holding = overWindow(type, toast);
    const title = holding.rows[Number(titleOf(holding, await reading(holding, true)).ref.slice(1))];
    assert.ok(holds(toast, middle(title[3])), 'the toast lies over the middle of the title');
    assert.deepEqual(await steps(holding), ['clear', 'clear']);
    assert.deepEqual(await steps(holding, titleOf), ['look', 'suspect']);
  });

test('a picture over the whole window is noted', async () => {
  assert.deepEqual(await steps(overWindow('RCTImageView')), ['look', 'suspect']);
});

test('a drawing order React does not tell leaves the cover unchecked', async () => {
  const twoRoots = recorded('plain-cover');
  twoRoots.hosts.push([null, 'RCTView', null, [...twoRoots.app], { order: 1 }]);
  assert.deepEqual(await steps(twoRoots), ['unchecked', 'unchecked']);
  const unplaced = recorded('plain-cover');
  const note = unplaced.hosts.findIndex(([, , testID]) => testID === NOTE);
  const cover = unplaced.hosts[note + 1];
  assert.ok(holds(cover[3]!, middle(unplaced.hosts[note][3]!)), 'the view drawn over the note');
  delete cover[4].order;
  assert.deepEqual(await steps(unplaced), ['look', 'unchecked']);
});

test('a Wait is judged by the element it counted, and by none for a text over several', async () => {
  const state = keyboardClosed('plain-cover');
  const text = state.rows.findIndex(([, , testID]) => testID === NOTE) + 1;
  const wait = async (quoted: string, labels: Record<number, string>) =>
    waitCover({ quoted, phrase: quoted }, await reading(state, true, labels));
  assert.equal(await wait(NOTE, {}), 'suspect');
  assert.equal(await wait('Milk and bread', { [text]: 'Milk and bread' }), 'suspect');
  // The text of the next note, which nothing covers.
  assert.equal(await wait('Eggs', { [text]: 'Eggs', [text + 3]: 'Eggs' }), 'clear');
  assert.equal(
    await wait('Milk and bread', { [text]: 'Milk', [text + 3]: 'and bread' }),
    undefined,
  );
});

// Only a reading of every view lists a wide view without a label. No recording holds one at an edge of the list.
for (const [edge, frame, testID, textAt] of [
  ['bottom', [0, 731, 402, 60], 'profile-note-5', 1],
  ['top', [0, 116, 402, 190], 'profile-name', 0],
] as const satisfies [string, Frame, string, number][])
  test(`a wide view without a label over the ${edge} of the list is noted, not left unchecked`, async () => {
    const state = recorded('list');
    const scroll = state.hosts.findIndex(([, type]) => type === 'RCTScrollView');
    const list = state.rows.findIndex(([, type]) => type === 'ScrollView');
    const row = state.rows.findIndex(([, , id]) => id === testID);
    assert.ok(holds(frame, middle(state.rows[row][3])), 'the view lies over the middle');
    state.hosts.push([state.hosts[scroll][0], 'RCTView', null, frame, { order: 1 }]);
    state.rows.push([state.rows[list][0], 'Other', null, frame]);
    const labels = { [row + textAt]: 'Tea' };
    const ordinary = await reading(state, false, labels);
    const every = await reading(state, true, labels);
    for (const quoted of [testID, 'Tea']) {
      const target = { quoted, phrase: quoted };
      assert.equal(targetEvidence(target, ordinary), 'pass', quoted);
      assert.equal(waitCover(target, ordinary, layout(state)), 'look', quoted);
      assert.equal(waitCover(target, every), 'suspect', quoted);
    }
  });

test('a row under the tab bar is not on screen, so no Wait on it is judged', async () => {
  const screen = await reading(recorded('list'), true);
  for (const quoted of ['profile-note-6', 'profile-note-7']) {
    assert.equal(targetEvidence({ quoted, phrase: quoted }, screen), 'fail');
    assert.equal(waitCover({ quoted, phrase: quoted }, screen), undefined);
  }
});

test('a row behind the keyboard is not on screen, so no Wait on it is judged', async () => {
  // Its middle under the keys, then under the keyboard's top edge, which iOS draws above the frame it reports.
  for (const higher of [0, 18]) {
    const state = recorded('plain-cover');
    const quoted = 'profile-note-1';
    const keys = state.rows.find(([, type]) => type === 'Keyboard')![3][1];
    const frame = state.rows.find(([, , testID]) => testID === quoted)![3];
    frame[1] -= higher;
    assert.equal(middle(frame)[1] < keys, higher > 0);
    const screen = await reading(state, true);
    assert.equal(targetEvidence({ quoted, phrase: quoted }, screen), 'fail');
    assert.equal(waitCover({ quoted, phrase: quoted }, screen), undefined);
  }
});

// Page sheets. iOS shows one lower than React lays it out, so an open element on it took the second reading every time,
// and a covered one got no note.
const NAME = 'rhf-preview-name';
const FORM = ['rhf-live-preview', 'rhf-save-btn', 'rhf-name'];
const SHEETS = ['sheet-open', 'sheet-cover'] as const;
// What the name on each answers when the rows of iOS tell where the sheet is.
const TOLD: Record<(typeof SHEETS)[number], [PaintCover, PaintCover]> = {
  'sheet-open': ['clear', 'clear'],
  'sheet-cover': ['look', 'suspect'],
};
const sheetIn = (state: Recorded): number =>
  state.hosts.findIndex(([, type]) => type === 'RNSModalScreen');
const sizeOf = ([, , width, height]: Frame): string => `${width}x${height}`;
const move = (frame: Frame, x: number, y: number): void => {
  frame[0] += x;
  frame[1] += y;
};
const rowOf = (state: Recorded, testID: string): number =>
  state.rows.findIndex(([, , id]) => id === testID);
// The rows iOS lists for the sheet itself.
const sheetRows = (state: Recorded) => {
  const size = sizeOf(state.hosts[sheetIn(state)][3]!);
  return state.rows.filter(([, , , frame]) => sizeOf(frame) === size);
};
// The rows the sheet holds, itself included.
const inSheet = (state: Recorded) => {
  const top = state.rows.indexOf(sheetRows(state)[0]);
  const held = (row: number | null): boolean =>
    row !== null && (row === top || held(state.rows[row][0]));
  return state.rows.filter((_, row) => held(row));
};

for (const [name, target, answers, rest] of [
  ['sheet-open', NAME, TOLD['sheet-open'], FORM],
  ['sheet-cover', NAME, TOLD['sheet-cover'], FORM],
  ['modal-sheet-open', 'sheet-row', TOLD['sheet-open'], ['sheet-cover-btn']],
  ['modal-sheet-cover', 'sheet-row', TOLD['sheet-cover'], ['sheet-cover-btn']],
] as const) {
  const state = recorded(name);
  test(`${state.state}: ${answers.join(', then ')}, and nothing over the rest`, async () => {
    assert.deepEqual(await steps(state, byID(target)), answers);
    for (const testID of rest)
      assert.deepEqual(await steps(state, byID(testID)), ['clear', 'clear'], testID);
  });
}

test('a page sheet is found where iOS shows it, however far that is and to the side too', async () => {
  for (const name of SHEETS) {
    const state = recorded(name);
    const sheet = inSheet(state);
    const [, , width, height] = state.app;
    const wide: Frame = [0, 0, 834, 1194];
    for (const [, , , frame] of [...state.rows, ...state.hosts])
      if (frame && frame[2] === width && frame[3] === height) frame.splice(0, 4, ...wide);
    for (const [, , , frame] of sheet) move(frame, 216, 129);
    assert.deepEqual(await steps(state, byID(NAME)), TOLD[name], name);
  }
});

test('a page sheet measured while it still comes up takes the second reading', async () => {
  const state = recorded('sheet-open');
  for (const [, , , frame] of inSheet(state)) move(frame, 0, 300);
  assert.deepEqual(await steps(state, byID(NAME)), ['look', 'clear']);
});

test('where the rows on a page sheet disagree, its own row tells its place, and without one nothing does', async () => {
  for (const name of SHEETS) {
    const state = recorded(name);
    move(state.rows[rowOf(state, 'rhf-save-btn')][3], 0, 7);
    assert.deepEqual(await steps(state, byID(NAME)), ['look', TOLD[name][1]], name);
    for (const row of sheetRows(state)) row[3] = [0, 0, 0, 0];
    assert.deepEqual(await steps(state, byID(NAME)), ['look', 'unchecked'], name);
  }
});

test('an element on a page sheet without a place is never clear, though another view has its frame', async () => {
  const state = recorded('sheet-open');
  move(state.rows[rowOf(state, 'rhf-save-btn')][3], 0, 7);
  for (const row of sheetRows(state)) row[3] = [0, 0, 0, 0];
  const [, , , name] = state.rows[rowOf(state, NAME)];
  state.hosts.push([0, 'RCTView', null, [...name], { order: 9 }]);
  assert.deepEqual(await steps(state, byID(NAME)), ['look', 'suspect']);
});

test('a testID listed twice does not tell where a page sheet is', async () => {
  for (const twice of ['by iOS', 'by React']) {
    const state = recorded('sheet-open');
    const row = state.rows[rowOf(state, 'rhf-save-btn')];
    if (twice === 'by iOS') state.rows.push(structuredClone(row));
    else state.hosts.push([0, 'RCTView', 'rhf-save-btn', [0, 0, 60, 31], { order: 9 }]);
    move(row[3], 0, 7);
    assert.deepEqual(await steps(state, byID(NAME)), ['clear', 'clear'], twice);
  }
});

test('a page sheet without a testID is found by its own row in the second reading, or not at all', async () => {
  for (const name of SHEETS) {
    const state = recorded(name);
    const row = rowOf(state, NAME);
    for (const fact of [...state.rows, ...state.hosts]) fact[2] = null;
    assert.deepEqual(await steps(state, byRow(row)), ['look', TOLD[name][1]], name);
    for (const itself of sheetRows(state)) itself[3] = [0, 0, 0, 0];
    assert.deepEqual(await steps(state, byRow(row)), ['look', 'unchecked'], name);
  }
});

test('a page sheet under the one that holds the element does not count, wherever it stands', async () => {
  for (const name of SHEETS)
    for (const nested of [false, true]) {
      const state = recorded(name);
      const upper = sheetIn(state);
      const lower = state.hosts.length;
      const { order } = state.hosts[upper][4];
      state.hosts.push([
        state.hosts[upper][0],
        'RNSModalScreen',
        null,
        [0, 0, 402, 822],
        { order, ownLayer: true },
      ]);
      state.hosts.push([
        lower,
        'RCTText',
        'lower-title',
        [16, 150, 200, 24],
        { order: 0, ownLayer: true },
      ]);
      for (const host of state.hosts.slice(0, lower))
        if (host[0] === state.hosts[lower][0] && host[4].order! >= order!) host[4].order! += 1;
      if (nested) state.hosts[upper][0] = lower;
      assert.deepEqual(await steps(state, byID(NAME)), TOLD[name], `${name}, nested ${nested}`);
    }
});

test('a full-window Modal on a page sheet is not moved with the sheet', async () => {
  for (const covered of [false, true])
    for (const testID of ['dialog-ok', null]) {
      const state = recorded('sheet-open');
      const modal = state.hosts.length;
      const button: Frame = [141, 500, 120, 44];
      // React places a Modal where it stands among the views around it, and what it holds from 0.
      state.hosts.push([
        sheetIn(state),
        'RCTModalHostView',
        null,
        [0, 116, 402, 874],
        { order: 9 },
      ]);
      state.hosts.push([modal, 'RCTView', null, [...state.app], { order: 0 }]);
      state.hosts.push([modal + 1, 'RCTView', testID, button, { order: 0 }]);
      const window = state.rows.push([0, 'Window', null, [...state.app]]) - 1;
      const row = state.rows.push([window, 'Button', testID, button]) - 1;
      if (covered) {
        const over: Frame = [150, 510, 100, 24];
        state.hosts.push([modal + 1, 'RCTView', null, over, { order: 1 }]);
        state.rows.push([window, 'Other', null, over]);
      }
      const expected = covered ? ['look', 'suspect'] : ['clear', 'clear'];
      assert.deepEqual(await steps(state, byRow(row)), expected, `testID ${testID}`);
    }
});

test('a modal over the whole window is judged as any other screen', async () => {
  for (const name of ['milk-and-bread', 'plain-cover'] as const) {
    const state = recorded(name);
    const screen = state.hosts.findIndex(([, type]) => type === 'RNSScreen');
    assert.equal(sizeOf(state.hosts[screen][3]!), sizeOf(state.app));
    const before = await steps(state);
    state.hosts[screen][1] = 'RNSModalScreen';
    assert.deepEqual(await steps(state), before, name);
    assert.equal(before[1], name === 'plain-cover' ? 'suspect' : 'clear');
  }
});

test('a row on a page sheet that React does not list is no reason for a note, and never clear under a cover', async () => {
  for (const covered of [false, true]) {
    const state = recorded('sheet-open');
    const title: Frame = [141, 700, 120, 24];
    const itself = state.rows.indexOf(sheetRows(state).at(-1)!);
    const row = state.rows.push([itself, 'StaticText', null, title]) - 1;
    if (covered) {
      const over: Frame = [100, 690, 200, 44];
      state.rows.push([itself, 'Other', null, over]);
      const laidOut: Frame = [...over];
      move(laidOut, 0, -sheetRows(state)[0][3][1]);
      state.hosts.push([sheetIn(state), 'RCTView', null, laidOut, { order: 9 }]);
    }
    assert.deepEqual(
      await steps(state, byRow(row)),
      covered ? ['look', 'unchecked'] : ['look', 'clear'],
    );
  }
});

test('a view outside the page sheet that iOS does not list gives an open element no note', async () => {
  const state = recorded('sheet-open');
  const [x, y] = middle(state.rows[rowOf(state, NAME)][3]);
  state.hosts.push([0, 'RCTView', null, [x - 100, y - 20, 200, 40], { order: 9 }]);
  assert.deepEqual(await steps(state, byID(NAME)), ['look', 'clear']);
});

// Header bars. React lays a page under the bar of a page sheet out 16 pt lower on the sheet than iOS shows it, so every
// view on it was looked for too low, and a covered element there got no note.
const COVERED = ['t-smallbar', 't-sameframe', 't-raisedearlier'];
const OPEN = ['l1-title', 't-ownicon', 't-ownphoto', 't-gap'];
// The rows of the title of the bar, of a text another view covers, and of one beside such a view: none has a testID.
const BARS = {
  'sheet-header': [10, 49, 53],
  'sheet-inner-header': [12, 51, 55],
  'full-modal-header': [7, 46, 50],
  'sheet-header-unnamed': [10, 24, 28],
} as const;
const BAR_SHEETS = ['sheet-header', 'sheet-inner-header'] as const;
const pageIn = (state: Recorded): number =>
  state.hosts.findIndex(([, type, , frame]) => type === 'RNSScreenContentWrapper' && frame![1] > 0);
const pageRows = (state: Recorded) => {
  const size = sizeOf(state.hosts[pageIn(state)][3]!);
  return state.rows.filter(([, , , frame]) => sizeOf(frame) === size);
};

for (const name of ['sheet-header', 'sheet-inner-header', 'full-modal-header'] as const) {
  const state = recorded(name);
  test(`${state.state}: only the covered ones are noted, and an open one costs one look`, async () => {
    const [title, covered, open] = BARS[name];
    for (const pick of [...COVERED.map(byID), byRow(covered)])
      assert.deepEqual(await steps(state, pick), ['look', 'suspect']);
    for (const pick of [...OPEN.map(byID), byRow(open), byRow(title)])
      assert.deepEqual(await steps(state, pick), ['clear', 'clear']);
  });
}

test('a page under a header bar without a testID is found by its own row in the second reading, or not at all', async () => {
  const [title, covered, open] = BARS['sheet-header-unnamed'];
  const state = recorded('sheet-header-unnamed');
  assert.deepEqual(await steps(state, byRow(covered)), ['look', 'suspect']);
  assert.deepEqual(await steps(state, byRow(open)), ['look', 'clear']);
  assert.deepEqual(await steps(state, byRow(title)), ['clear', 'clear']);
  for (const row of pageRows(state)) row[3] = [0, 0, 0, 0];
  for (const row of [covered, open])
    assert.deepEqual(await steps(state, byRow(row)), ['look', 'unchecked'], `row ${row}`);
});

test('a header bar iOS does not list leaves what it may cover on its sheet unchecked', async () => {
  for (const name of BAR_SHEETS) {
    const state = recorded(name);
    for (const row of state.rows) if (row[1] === 'NavigationBar') row[1] = 'Other';
    assert.deepEqual(await steps(state, byID('t-gap')), ['look', 'clear'], name);
    for (const row of sheetRows(state)) row[3] = [0, 0, 0, 0];
    assert.deepEqual(await steps(state, byID('t-gap')), ['look', 'unchecked'], name);
  }
});

test('a row under a header bar that React does not list is never clear under a cover', async () => {
  for (const covered of [false, true]) {
    const state = recorded('sheet-header');
    // As on a page without a safe area view, which is 16 pt shorter than the page.
    const { 1: top, 3: height } = state.hosts[pageIn(state)][3]!;
    for (const [, , , frame] of [...state.rows, ...state.hosts])
      if (frame && frame[2] === 402 && frame[3] === height - 16)
        frame.splice(1, 3, frame[1] - 16, 402, height);
    assert.equal(top, 70);
    const page = state.rows.indexOf(pageRows(state)[0]);
    const row = state.rows.push([page, 'StaticText', null, [141, 700, 120, 24]]) - 1;
    if (covered) {
      state.rows.push([page, 'Other', null, [100, 690, 200, 44]]);
      // The page lies at 116 on the screen and at 70 in React's layout.
      state.hosts.push([pageIn(state), 'RCTView', null, [100, 644, 200, 44], { order: 9 }]);
    }
    assert.deepEqual(
      await steps(state, byRow(row)),
      covered ? ['look', 'unchecked'] : ['look', 'clear'],
    );
  }
});

test('an element under the header bar of a page sheet is noted', async () => {
  for (const name of BAR_SHEETS) {
    const state = recorded(name);
    const under: Frame = [16, 118, 100, 12];
    state.rows[rowOf(state, 't-gap')][3] = under;
    const host = state.hosts.find(([, , id]) => id === 't-gap')!;
    host[3] = [16, 72, 100, 12];
    assert.deepEqual(await steps(state, byID('t-gap')), ['look', 'suspect'], name);
  }
});

test('a page sheet with a header bar measured while it still comes up takes the second reading', async () => {
  for (const name of BAR_SHEETS) {
    const state = recorded(name);
    for (const [, , , frame] of inSheet(state)) move(frame, 0, 300);
    assert.deepEqual(await steps(state, byID('t-gap')), ['look', 'clear'], name);
  }
});

// iOS shows a sheet at half height smaller than React lays it out, so no reading places what it holds.
test('a page sheet iOS shows smaller is unchecked, after the first look when that lists the sheet', async () => {
  for (const listed of [true, false]) {
    const state = recorded('half-sheet');
    // The runner lists a toolbar over the whole sheet in every reading.
    const toolbar = state.rows.find(([, type]) => type === 'Toolbar')!;
    assert.deepEqual(toolbar[3], [8, 385.26, 386, 480.74]);
    if (!listed) toolbar[1] = 'Other';
    for (const testID of [...COVERED, ...OPEN])
      assert.deepEqual(
        await steps(state, byID(testID)),
        [listed ? 'unchecked' : 'look', 'unchecked'],
        testID,
      );
  }
});

test('a page sheet with a smaller view of its shape on it is not taken for such a sheet', async () => {
  const state = recorded('sheet-header-unnamed');
  const [, , open] = BARS['sheet-header-unnamed'];
  // A sheet of 402 by 812 points, and a view 96 percent as wide and as high.
  state.rows.push([state.rows.indexOf(sheetRows(state)[0]), 'Other', null, [8, 78, 386, 780]]);
  assert.deepEqual(await steps(state, byRow(open)), ['look', 'clear']);
});

test('a small element, shown less than a point smaller, does not place such a sheet', async () => {
  const state = recorded('half-sheet');
  // The same sheet without a page of its own under the bar.
  const page = state.hosts[pageIn(state)];
  page[1] = 'RCTView';
  for (const fact of [...state.rows, ...state.hosts]) if (fact[2] !== 't-smallbar') fact[2] = null;
  // iOS shows the sheet at 386 of its 402 points, from the point (8, 385.26).
  const share = 386 / 402;
  const dot: Frame = [190, 480, 20, 20];
  state.hosts.push([state.hosts.indexOf(page), 'RCTView', 'dot', dot, { order: 9 }]);
  const shown = dot.map((edge) => edge * share) as Frame;
  move(shown, 8, 385.26);
  state.rows.push([rowOf(state, 't-smallbar'), 'Other', 'dot', shown]);
  assert.deepEqual(await steps(state, byID('t-smallbar')), ['unchecked', 'unchecked']);
});
