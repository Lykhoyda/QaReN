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
