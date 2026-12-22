// The Test App's Profile screen as the iOS runner reported it on an iPhone 17 simulator with iOS 26.5, a saved note
// shown whole above the open software keyboard. The keyboard is drawn from y 566; its Keyboard element starts at 583.
// Rows are [parent row, type, testID, label, frame]; rows of no use here are left out.
import { join, type NativeNode, type Screen } from '../../../dist/qa/screen.js';

type Frame = readonly [number, number, number, number];
type Row = readonly [number | null, string, string | null, string | null, Frame];

// The short reading a Wait polls: the keyboard's windows come first and wrappers are flattened away.
const WAIT: readonly Row[] = [
  [null, 'Application', null, 'rn-dev-agent-test', [0, 0, 402, 874]],
  [0, 'Window', null, 'Emoji', [0, 0, 402, 874]],
  [1, 'Other', null, 'Emoji', [0, 0, 402, 874]],
  [2, 'Other', null, 'Emoji', [0, 566, 402, 308]],
  [3, 'Other', null, 'Padding-Left', [0, 583, 402, 233]],
  [4, 'Keyboard', null, 'Padding-Left', [0, 583, 402, 233]],
  [5, 'Other', 'UIKeyboardLayoutStar Preview', 'Padding-Left', [0, 583, 402, 233]],
  [6, 'Key', null, 'Padding-Left', [0, 583, 0, 0]],
  [3, 'Other', null, 'Emoji', [0, 583, 402, 291]],
  [0, 'Window', null, null, [0, 0, 402, 874]],
  [9, 'Other', 'inputView', null, [0, 566, 402, 308]],
  [0, 'Other', 'app-root', null, [0, 0, 402, 874]],
  [0, 'Other', null, 'home handler', [0, 0, 402, 874]],
  [12, 'Other', null, 'Bottom Sheet', [0, 0, 402, 874]],
  [13, 'Other', null, 'Profile', [0, 0, 402, 791]],
  [14, 'Other', null, 'Vertical scroll bar, 1 page', [0, 116, 402, 675]],
  [15, 'Other', null, 'Profile avatar initials', [0, 116, 402, 675]],
  [16, 'ScrollView', null, 'Profile avatar initials', [0, 116, 402, 675]],
  [17, 'Other', null, 'Profile avatar initials', [0, 116, 402, 479.67]],
  [18, 'StaticText', 'profile-notes-count', '1 note', [351, 461.33, 35, 17.67]],
  [19, 'StaticText', null, '1 note', [351, 461.33, 35, 17.67]],
  [18, 'TextField', 'profile-notes-input', null, [17, 490.67, 300.33, 31]],
  [18, 'Other', 'profile-notes-save', 'Save', [325.33, 489.67, 60.67, 33]],
  [18, 'Other', 'profile-note-0', null, [16, 529.67, 370, 38]],
  [18, 'StaticText', null, 'Ready for the demo', [26.33, 540, 349, 17]],
  [17, 'Other', null, 'Vertical scroll bar, 1 page', [369, 116, 30, 675]],
  [17, 'Other', null, 'Horizontal scroll bar, 1 page', [0, 758, 402, 30]],
  [13, 'Other', null, 'Bottom Sheet', [0, 874, 402, 24]],
  [13, 'Other', 'tab-home-press-counters', 'home handler', [230.67, 66, 163.33, 17.33]],
  [13, 'Other', null, 'Quick add', [340, 742, 42, 42]],
  [13, 'Other', null, 'Home, tab, 1 of 4', [0, 791, 402, 83]],
];

// The full reading of the same screen: transparent full-screen layers and the keyboard's windows come after the list.
const FULL: readonly Row[] = [
  [null, 'Application', null, 'rn-dev-agent-test', [0, 0, 402, 874]],
  [0, 'Window', null, null, [0, 0, 402, 874]],
  [1, 'Other', 'app-root', null, [0, 0, 402, 874]],
  [1, 'Other', null, null, [0, 0, 402, 791]],
  [3, 'Other', null, null, [0, 116, 402, 675]],
  [4, 'Other', null, 'Profile avatar initials', [0, 116, 402, 675]],
  [5, 'ScrollView', null, 'Profile avatar initials', [0, 116, 402, 675]],
  [6, 'Other', null, 'Profile avatar initials', [0, 116, 402, 479.67]],
  [7, 'Other', null, 'Profile avatar initials', [0, 116, 402, 479.67]],
  [8, 'StaticText', 'profile-notes-count', '1 note', [351, 461.33, 35, 17.67]],
  [9, 'StaticText', null, '1 note', [351, 461.33, 35, 17.67]],
  [8, 'Other', null, null, [16, 489.67, 302.33, 33]],
  [11, 'TextField', 'profile-notes-input', null, [17, 490.67, 300.33, 31]],
  [8, 'Other', 'profile-notes-save', 'Save', [325.33, 489.67, 60.67, 33]],
  [8, 'Other', 'profile-note-0', null, [16, 529.67, 370, 38]],
  [8, 'StaticText', null, 'Ready for the demo', [26.33, 540, 349, 17]],
  [15, 'StaticText', null, 'Ready for the demo', [26.33, 540, 349, 17]],
  [6, 'Other', null, 'Vertical scroll bar, 1 page', [369, 116, 30, 675]],
  [17, 'Other', null, null, [396, 359.33, 3, 428.67]],
  [6, 'Other', null, 'Horizontal scroll bar, 1 page', [0, 758, 402, 30]],
  [19, 'Other', null, null, [65, 785, 272, 3]],
  [3, 'Other', null, null, [0, 0, 402, 791]],
  [3, 'Other', null, null, [0, 0, 402, 791]],
  [1, 'Other', null, 'Bottom Sheet', [0, 874, 402, 24]],
  [23, 'Other', null, 'Bottom sheet handle', [0, 874, 402, 24]],
  [1, 'Other', 'tab-home-press-counters', 'home handler', [230.67, 66, 163.33, 17.33]],
  [1, 'Other', null, 'Quick add', [340, 742, 42, 42]],
  [26, 'Button', 'quick-add-fab', 'Quick add', [340, 742, 42, 42]],
  [1, 'Other', null, 'Home, tab, 1 of 4', [0, 791, 402, 83]],
  [28, 'Other', null, null, [0, 791.33, 402, 82.67]],
  [1, 'Other', null, null, [0, 0, 402, 874]],
  [1, 'Other', null, null, [0, 0, 402, 874]],
  [0, 'Window', null, null, [0, 0, 402, 874]],
  [32, 'Other', null, null, [0, 0, 402, 874]],
  [32, 'Other', null, null, [0, 566, 402, 308]],
  [34, 'Other', 'inputView', null, [0, 566, 402, 308]],
  [0, 'Window', null, 'Emoji', [0, 0, 402, 874]],
  [36, 'Other', null, 'Emoji', [0, 566, 402, 308]],
  [37, 'Other', null, null, [0, 566, 402, 308]],
  [37, 'Other', null, 'Padding-Left', [0, 583, 402, 233]],
  [39, 'Keyboard', null, 'Padding-Left', [0, 583, 402, 233]],
  [40, 'Other', 'UIKeyboardLayoutStar Preview', 'Padding-Left', [0, 583, 402, 233]],
  [41, 'Key', null, 'q', [4.67, 590, 39.33, 54]],
  [37, 'Other', null, 'Emoji', [0, 583, 402, 291]],
];

export const READINGS = { wait: WAIT, full: FULL };

export interface NoteScreen {
  // Where the note's 38 pt frame starts; the recorded one starts at 529.67.
  noteY?: number;
  // Views the app draws after the rest of its Profile screen, outside the note's list.
  over?: Frame[];
  // Buttons of the note's row, captured right after the note.
  inRow?: Frame[];
  // An untagged bar the app draws over the note inside the note's list.
  listBar?: Frame;
  // A button the app floats over the note's list, captured right after it: this list hides its indicators.
  floating?: Frame;
  // Views the app docks to the keyboard, captured in the window that holds the keyboard's input view.
  docked?: Frame[];
  // The button of an app alert, whose window iOS lists before the app's.
  alertButton?: Frame;
  // The note as a direct child of the screen instead of a row of its list.
  unlisted?: boolean;
  // The capture without the containers that hold the Keyboard element.
  bareKeyboard?: boolean;
  // Where the keyboard is drawn from; the recorded one is drawn from 566.
  drawnTop?: number;
  // Where the note's list starts and ends, its indicators with it; the recorded one runs from 116 to 791.
  listTop?: number;
  listBottom?: number;
  // The note in a sideways list of its own, one row high, inside the recorded list.
  rowList?: boolean;
}

export function noteScreen(
  rows: readonly Row[],
  {
    noteY = 529.67,
    over = [],
    inRow = [],
    listBar,
    floating,
    docked = [],
    alertButton,
    unlisted,
    bareKeyboard,
    drawnTop = 566,
    listTop = 116,
    listBottom = 791,
    rowList,
  }: NoteScreen = {},
): Screen {
  const row = (test: (row: Row) => boolean): number => {
    const i = rows.findIndex(test);
    if (i < 0) throw new Error('the recorded screen lost a row this fixture builds on');
    return i;
  };
  const windowOf = (i: number): number => (rows[i][1] === 'Window' ? i : windowOf(rows[i][0]!));
  const note = row(([, , testID]) => testID === 'profile-note-0');
  const text = row(([, , , label]) => label === 'Ready for the demo');
  const keyboard = row(([, type]) => type === 'Keyboard');
  const inputView = row(([, , testID]) => testID === 'inputView');
  const app = rows[row(([, , , label]) => label === 'Home, tab, 1 of 4')][0]!;
  const list = rows[note][0]!;

  const nodes: NativeNode[] = [];
  const placed = new Map<number, number>();
  const add = (
    parent: number | null,
    type: string,
    frame: Frame,
    testID?: string | null,
    label?: string | null,
  ) => {
    const [x, y, width, height] = frame;
    nodes.push({
      ref: `@${nodes.length}`,
      index: nodes.length,
      ...(parent === null ? {} : { parentIndex: parent }),
      type,
      ...(testID ? { identifier: testID } : {}),
      ...(label ? { label } : {}),
      hittable: width > 0 && height > 0,
      rect: { x, y, width, height },
    });
  };
  const listHeight = listBottom - listTop;
  const placedFrame = (i: number): Frame => {
    const [, , , label, [x, y, width, height]] = rows[i];
    if (i === note || label === 'Ready for the demo') return [x, y + noteY - 529.67, width, height];
    if (y === 116 && height === 675) return [x, listTop, width, listHeight];
    // The horizontal strip and its thumb keep their distance to the list's bottom.
    if (y === 758 || y === 785) return [x, y + listBottom - 791, width, height];
    if (y === 566) return [x, drawnTop, width, 874 - drawnTop];
    return rows[i][4];
  };
  const lastText = rows.findLastIndex(([, , , label]) => label === 'Ready for the demo');
  rows.forEach(([from, type, testID, label, [, , width, height]], i) => {
    // Only the indicators' strips and thumbs measure 30 or 3 pt across.
    if (floating && [30, 3].includes(Math.min(width, height))) return;
    let parent = from === null ? null : placed.get(from)!;
    if (unlisted && (i === note || i === text)) parent = placed.get(app)!;
    if (bareKeyboard && i === keyboard) parent = placed.get(windowOf(keyboard))!;
    if (rowList && i === note) {
      placed.set(rows.length, nodes.length);
      add(parent, 'ScrollView', [0, noteY, 402, 38]);
    }
    if (rowList && (i === note || i === text)) parent = placed.get(rows.length)!;
    placed.set(i, nodes.length);
    add(parent, type, placedFrame(i), testID, label);
    if (i === 0 && alertButton) {
      const [x, y, width, height] = alertButton;
      add(0, 'Window', rows[0][4]);
      add(1, 'Element(7)', [x - 16, y - 88, width + 32, height + 104], null, 'Name this note');
      add(2, 'Button', alertButton, null, 'OK');
    }
    if (i === note) inRow.forEach((frame, n) => add(parent, 'Button', frame, `in-row-${n}`));
    if (i === lastText && rowList) {
      const strip = (frame: Frame, label: string) =>
        add(placed.get(rows.length)!, 'Other', frame, null, label);
      strip([369, noteY, 30, 38], 'Vertical scroll bar, 1 page');
      strip([0, noteY + 5, 402, 30], 'Horizontal scroll bar, 1 page');
    }
    if (i === lastText && listBar) add(placed.get(list)!, 'Other', listBar);
    if (i === lastText && floating) add(placed.get(app)!, 'Button', floating, 'floating');
    if (i === inputView)
      docked.forEach((frame, n) => add(placed.get(windowOf(i))!, 'Other', frame, `docked-${n}`));
  });
  over.forEach((frame, n) => add(placed.get(app)!, 'Other', frame, `over-${n}`));
  const screen = join(nodes, [], 'app', { native: 'complete', react: 'complete' });
  screen.keyboardVisible = true;
  return screen;
}
