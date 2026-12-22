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
  [6, 'Other', null, 'Horizontal scroll bar, 1 page', [0, 758, 402, 30]],
  [3, 'Other', null, null, [0, 0, 402, 791]],
  [3, 'Other', null, null, [0, 0, 402, 791]],
  [1, 'Other', null, 'Bottom Sheet', [0, 874, 402, 24]],
  [21, 'Other', null, 'Bottom sheet handle', [0, 874, 402, 24]],
  [1, 'Other', 'tab-home-press-counters', 'home handler', [230.67, 66, 163.33, 17.33]],
  [1, 'Other', null, 'Quick add', [340, 742, 42, 42]],
  [24, 'Button', 'quick-add-fab', 'Quick add', [340, 742, 42, 42]],
  [1, 'Other', null, 'Home, tab, 1 of 4', [0, 791, 402, 83]],
  [26, 'Other', null, null, [0, 791.33, 402, 82.67]],
  [1, 'Other', null, null, [0, 0, 402, 874]],
  [1, 'Other', null, null, [0, 0, 402, 874]],
  [0, 'Window', null, null, [0, 0, 402, 874]],
  [30, 'Other', null, null, [0, 0, 402, 874]],
  [30, 'Other', null, null, [0, 566, 402, 308]],
  [32, 'Other', 'inputView', null, [0, 566, 402, 308]],
  [0, 'Window', null, 'Emoji', [0, 0, 402, 874]],
  [34, 'Other', null, 'Emoji', [0, 566, 402, 308]],
  [35, 'Other', null, null, [0, 566, 402, 308]],
  [35, 'Other', null, 'Padding-Left', [0, 583, 402, 233]],
  [37, 'Keyboard', null, 'Padding-Left', [0, 583, 402, 233]],
  [38, 'Other', 'UIKeyboardLayoutStar Preview', 'Padding-Left', [0, 583, 402, 233]],
  [39, 'Key', null, 'q', [4.67, 590, 39.33, 54]],
  [35, 'Other', null, 'Emoji', [0, 583, 402, 291]],
];

export const READINGS = { wait: WAIT, full: FULL };

export interface NoteScreen {
  // Where the note's 38 pt frame starts; the recorded one starts at 529.67.
  noteY?: number;
  // Views the app draws after the rest of its Profile screen, outside the note's list.
  over?: Frame[];
  // Buttons of the note's row, captured right after the note.
  inRow?: Frame[];
  // Views the app docks to the keyboard, captured in the window that holds the keyboard's input view.
  docked?: Frame[];
  // The button of an app alert, whose window iOS lists before the app's.
  alertButton?: Frame;
  // The note as a direct child of the screen instead of a row of its list.
  unlisted?: boolean;
  // The capture without the containers that hold the Keyboard element.
  bareKeyboard?: boolean;
}

export function noteScreen(
  rows: readonly Row[],
  {
    noteY = 529.67,
    over = [],
    inRow = [],
    docked = [],
    alertButton,
    unlisted,
    bareKeyboard,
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
  rows.forEach(([from, type, testID, label, [x, y, width, height]], i) => {
    const moved = i === note || label === 'Ready for the demo';
    let parent = from;
    if (unlisted && (i === note || i === text)) parent = app;
    if (bareKeyboard && i === keyboard) parent = windowOf(keyboard);
    placed.set(i, nodes.length);
    add(
      parent === null ? null : placed.get(parent)!,
      type,
      [x, moved ? y + noteY - 529.67 : y, width, height],
      testID,
      label,
    );
    if (i === 0 && alertButton) {
      const [x, y, width, height] = alertButton;
      add(0, 'Window', rows[0][4]);
      add(1, 'Element(7)', [x - 16, y - 88, width + 32, height + 104], null, 'Name this note');
      add(2, 'Button', alertButton, null, 'OK');
    }
    if (i === note)
      inRow.forEach((frame, n) => add(placed.get(list)!, 'Button', frame, `in-row-${n}`));
    if (i === inputView)
      docked.forEach((frame, n) => add(placed.get(windowOf(i))!, 'Other', frame, `docked-${n}`));
  });
  over.forEach((frame, n) => add(placed.get(app)!, 'Other', frame, `over-${n}`));
  const screen = join(nodes, []);
  screen.keyboardVisible = true;
  return screen;
}
