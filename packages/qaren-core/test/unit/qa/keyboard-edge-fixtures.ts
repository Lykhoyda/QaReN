// The Test App's Profile screen as the iOS runner reported it on an iPhone 17 simulator with iOS 26.5, a saved note
// shown whole above the open software keyboard. The keyboard is drawn from y 566; its Keyboard element starts at 583.
// Rows are [parent row, type, testID, label, frame]; rows of no use here are left out.
import { captureScreen } from '../../../dist/qa/capture.js';
import type { NativeNode, Screen } from '../../../dist/qa/screen.js';

type Frame = readonly [number, number, number, number];
type Row = readonly [number | null, string, string | null, string | null, Frame];

// The short reading a Wait polls: the keyboard's windows come first and wrappers are flattened away.
const SHORT: readonly Row[] = [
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
  [17, 'Other', null, 'Vertical scroll bar, 1 page', [369, 116, 30, 675]],
  [17, 'Other', null, 'Horizontal scroll bar, 1 page', [0, 758, 402, 30]],
  [13, 'Other', null, 'Bottom Sheet', [0, 874, 402, 24]],
  [13, 'Other', 'tab-home-press-counters', 'home handler', [230.67, 66, 163.33, 17.33]],
  [13, 'Other', null, 'Quick add', [340, 742, 42, 42]],
  [13, 'Other', null, 'Home, tab, 1 of 4', [0, 791, 402, 83]],
];

// Every view of the same screen: transparent full-screen layers and the keyboard's windows come after the list.
const EVERY: readonly Row[] = [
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
  [6, 'Other', null, 'Vertical scroll bar, 1 page', [369, 116, 30, 675]],
  [15, 'Other', null, null, [396, 359.33, 3, 428.67]],
  [6, 'Other', null, 'Horizontal scroll bar, 1 page', [0, 758, 402, 30]],
  [17, 'Other', null, null, [65, 785, 272, 3]],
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

type Listed = readonly [number, string, string | null, string | null, Frame];

const NOTE_TEXT = 'Ready for the demo';
const text = (frame: Frame): Listed[] => [
  [0, 'StaticText', null, NOTE_TEXT, frame],
  [1, 'StaticText', null, NOTE_TEXT, frame],
];
const WHOLE_LINE: Frame = [26.33, 540, 349, 17];
const BESIDE_AN_ICON: Frame = [26.67, 540.33, 166, 17];
const BESIDE_A_WORD: Frame = [26.67, 540.33, 154.67, 17];
const ICON: Frame = [192.67, 540.33, 17, 17];
const DRAWING: Frame = [193.73, 542.99, 14.88, 12.75];
const drawnIcon: Listed[] = [
  [0, 'Other', 'phosphor-react-native-heart-fill', null, ICON],
  [1, 'Other', null, null, DRAWING],
  [2, 'Other', null, null, DRAWING],
  [3, 'Other', null, null, DRAWING],
];
const MIDDLE: Frame = [141, 537.67, 120, 18];

// What the same screen listed right after the note, with a view of the note's own in its middle or a view the app draws
// over it: [depth below the note's list, type, testID, label, frame]. iOS lists neither kind under the note. The labels
// stand in for the recorded ones.
export const RECORDED = {
  'only its text': text(WHOLE_LINE),
  'a plain bar over its middle': [...text(WHOLE_LINE), [0, 'Other', null, null, MIDDLE]],
  'a bar with a testID over its middle': [
    ...text(WHOLE_LINE),
    [0, 'Other', 'cover-view', null, MIDDLE],
  ],
  'an icon of its own with a testID': [
    ...text(BESIDE_AN_ICON),
    [0, 'Other', 'own-icon', null, ICON],
    ...drawnIcon,
  ],
  'a field of its own': [
    [0, 'Other', null, null, WHOLE_LINE],
    [1, 'TextField', null, null, WHOLE_LINE],
  ],
  'a field of its own with a testID': [
    [0, 'Other', null, null, WHOLE_LINE],
    [1, 'TextField', 'own-input', null, WHOLE_LINE],
  ],
  'a word of its own with a testID': [
    ...text(BESIDE_A_WORD),
    [0, 'StaticText', 'own-label', 'today', [181.33, 540.33, 39.67, 17]],
    [1, 'StaticText', null, 'today', [181.33, 540.33, 39.67, 17]],
  ],
  'an icon of its own': [...text(BESIDE_AN_ICON), ...drawnIcon],
  'a picture of its own': [
    ...text(BESIDE_AN_ICON),
    [0, 'Other', null, null, ICON],
    [1, 'Image', 'own-picture', null, ICON],
  ],
  'a button of its own': [
    ...text(BESIDE_A_WORD),
    [0, 'Button', 'own-button', 'Share', [181.33, 540.33, 40, 17]],
  ],
  // Listed between the note and its text, though drawn over both.
  'a view over the whole of it': [
    [0, 'Other', 'cover-whole', null, [16, 529.67, 370, 38]],
    ...text(WHOLE_LINE),
  ],
  'a picture over its middle': [
    ...text(WHOLE_LINE),
    [0, 'Other', null, null, MIDDLE],
    [1, 'Image', 'cover-image', null, MIDDLE],
  ],
  'a button over its middle': [...text(WHOLE_LINE), [0, 'Button', 'cover-button', 'Add', MIDDLE]],
} satisfies Record<string, Listed[]>;

// React's view: [depth, host type, testID, frame, pointerEvents, zIndex, place], each listed under its parent in the
// order React Native draws them, so a later one lies over an earlier one beside it unless its zIndex or place says
// otherwise. A null frame is one React did not measure.
type Place = 'static' | 'own layer';
type Host = readonly [
  number,
  string,
  string | null,
  Frame | null,
  ('none' | 'box-none')?,
  (number | 'unread')?,
  Place?,
];

const LINE_BOX: Frame = [26.67, 540.33, 349, 17];
const besideAnIcon = (...own: Host[]): Host[] => [
  [0, 'RCTView', null, LINE_BOX],
  [1, 'RCTText', null, BESIDE_AN_ICON],
  ...own,
];
const wholeLine = (...covers: Host[]): Host[] => [[0, 'RCTText', null, WHOLE_LINE], ...covers];
const reactIcon = (depth: number): Host[] => [
  [depth, 'RNSVGSvgView', 'phosphor-react-native-heart-fill', ICON],
  [depth + 1, 'RNSVGGroup', null, ICON],
  [depth + 2, 'RNSVGGroup', null, ICON],
  [depth + 3, 'RNSVGPath', null, ICON],
];

// React's views of the note in each state, by depth below the note: a view drawn over it stands beside it, at -1.
const NOTE_HOSTS: Record<keyof typeof RECORDED, Host[]> = {
  'only its text': wholeLine(),
  'a plain bar over its middle': wholeLine([-1, 'RCTView', null, MIDDLE]),
  'a bar with a testID over its middle': wholeLine([-1, 'RCTView', 'cover-view', MIDDLE]),
  'an icon of its own with a testID': besideAnIcon(
    [1, 'RCTView', 'own-icon', ICON],
    ...reactIcon(2),
  ),
  'a field of its own': [[0, 'RCTSinglelineTextInputView', null, WHOLE_LINE]],
  'a field of its own with a testID': [[0, 'RCTSinglelineTextInputView', 'own-input', WHOLE_LINE]],
  'a word of its own with a testID': [
    [0, 'RCTView', null, LINE_BOX],
    [1, 'RCTText', null, BESIDE_A_WORD],
    [1, 'RCTText', 'own-label', [181.33, 540.33, 39.67, 17]],
  ],
  'an icon of its own': besideAnIcon(...reactIcon(1)),
  'a picture of its own': besideAnIcon([1, 'RCTImageView', 'own-picture', ICON]),
  'a button of its own': [
    [0, 'RCTView', null, LINE_BOX],
    [1, 'RCTText', null, BESIDE_A_WORD],
    [1, 'RCTView', 'own-button', [181.33, 540.33, 40, 17]],
  ],
  'a view over the whole of it': wholeLine([-1, 'RCTView', 'cover-whole', [16, 529.67, 370, 38]]),
  'a picture over its middle': wholeLine([-1, 'RCTImageView', 'cover-image', MIDDLE]),
  'a button over its middle': wholeLine([-1, 'RCTView', 'cover-button', MIDDLE]),
};

const FULL: Frame = [0, 0, 402, 874];
const CARD: Frame = [8, 485, 386, 90];
const EARLIER_BUTTON: Frame = [181.33, 430, 40, 17];
const BACKDROP_TEXT: Frame = [120, 536, 162, 24];
// What a backdrop holds over the note: a text, listed by iOS too, or a padded wrapper that only React lists.
const BACKDROPS = {
  empty: [],
  unmeasured: [],
  'holding a text': [[3, 'RCTText', null, BACKDROP_TEXT]],
  'holding a padded wrapper': [[3, 'RCTView', null, [16, 500, 370, 66]]],
} satisfies Record<string, Host[]>;

export interface NoteScreen {
  // One of the recorded states of the note.
  state?: keyof typeof RECORDED;
  // Views added to that state after its own: React's, by depth below the note, and iOS's, by depth below its list.
  added?: { hosts?: Host[]; rows?: Listed[] };
  // A view the app draws over its whole screen that takes the touches, and what it holds; iOS lists the view itself as it
  // lists the see-through layers.
  backdrop?: keyof typeof BACKDROPS;
  // The capture without React's hosts, as in a release build.
  noReact?: boolean;
  // Where the note's 38 pt frame starts; the recorded one starts at 529.67.
  noteY?: number;
  // Views the app draws after the rest of its Profile screen, outside the note's list.
  over?: Frame[];
  // Buttons of the note's row, captured right after the note.
  inRow?: Frame[];
  // A field of the note's row with a 1 pt border, by React's frame: iOS reports it inside the border, as it does the
  // screen's own field.
  borderedField?: Frame;
  // An earlier row's button, with the testID of the note's own and another label.
  earlierButton?: boolean;
  // A button inside a native control of the note's row, of which React lists only the control.
  nativeButton?: Frame;
  // An untagged bar the app draws over the note where iOS, which lists the views of a list by position, lists it first.
  earlyBar?: Frame;
  // How that bar, or one of `over`, lets touches through: by itself, or as the content of a full-screen layer that does.
  barPassesTouches?: 'none' | 'box-none' | 'in a layer';
  // A view of the screen that the note is drawn over, listed before it: its type, testID and frame.
  under?: readonly [string, string | null, Frame];
  // The view, by testID, that keeps touches from all it holds.
  boxOnly?: 'app-root' | 'profile-note-0';
  // A list the app draws with a zIndex, in a view that stands before the note: that view's type and zIndex.
  raised?: {
    frame: Frame;
    zIndex: number | 'unread';
    holder: readonly [string, number?, Place?];
  };
  // A view over the whole screen that React lists before it: an app modal, or a view of a second React root.
  front?: 'modal' | 'root';
  // How the note lets touches through, and the zIndex it has in the plain card around it.
  notePassesTouches?: 'none';
  noteZIndex?: number;
  // The note's position, which React Native draws under every view that has another one.
  notePosition?: 'static';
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

export async function noteScreen(
  everyView: boolean,
  {
    state = 'only its text',
    added: { hosts: addedHosts = [], rows: addedRows = [] } = {},
    backdrop,
    noReact,
    noteY = 529.67,
    over = [],
    inRow = [],
    borderedField,
    earlierButton,
    nativeButton,
    earlyBar,
    barPassesTouches,
    under,
    boxOnly,
    raised,
    front,
    notePassesTouches,
    noteZIndex,
    notePosition,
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
  // The runner stopped before the end of its list.
  truncated = false,
): Promise<Screen> {
  const rows = everyView ? EVERY : SHORT;
  const row = (test: (row: Row) => boolean): number => {
    const i = rows.findIndex(test);
    if (i < 0) throw new Error('the recorded screen lost a row this fixture builds on');
    return i;
  };
  const windowOf = (i: number): number => (rows[i][1] === 'Window' ? i : windowOf(rows[i][0]!));
  const note = row(([, , testID]) => testID === 'profile-note-0');
  const keyboard = row(([, type]) => type === 'Keyboard');
  const inputView = row(([, , testID]) => testID === 'inputView');
  const app = rows[row(([, , , label]) => label === 'Home, tab, 1 of 4')][0]!;

  const nodes: NativeNode[] = [];
  const placed = new Map<number, number>();
  const add = (
    parent: number | null,
    type: string,
    frame: Frame,
    testID?: string | null,
    label?: string | null,
  ) => {
    // The runner keeps an Other with no label or testID out of its short reading.
    if (!everyView && type === 'Other' && !testID && !label) return;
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
  const moved = ([x, y, width, height]: Frame): Frame => [x, y + (noteY - 529.67), width, height];
  const placedFrame = (i: number): Frame => {
    const [x, y, width, height] = rows[i][4];
    if (i === note) return moved(rows[i][4]);
    if (y === 116 && height === 675) return [x, listTop, width, listHeight];
    // The horizontal strip and its thumb keep their distance to the list's bottom.
    if (y === 758 || y === 785) return [x, y + listBottom - 791, width, height];
    if (y === 566) return [x, drawnTop, width, 874 - drawnTop];
    return rows[i][4];
  };
  // React's hosts on that screen, less those of no use here. Views of the keyboard's window and of an alert are not the
  // app's, so React knows none of them.
  const hosts = (): Host[] => {
    const beside = rowList ? 6 : unlisted ? 4 : 5;
    const at = noteZIndex === undefined ? beside : beside + 1;
    return [
      ...(front === 'root' ? [[0, 'RCTView', null, FULL] as const] : []),
      [0, 'RCTView', null, FULL, 'box-none'],
      [1, 'RCTView', 'app-root', FULL],
      [2, 'RCTView', null, FULL],
      ...(front === 'modal'
        ? ([
            [3, 'RCTModalHostView', null, FULL],
            [4, 'RCTView', null, FULL],
          ] as Host[])
        : []),
      [3, 'RNSScreen', null, [0, 0, 402, 791], 'box-none'],
      [4, 'RCTScrollView', null, [0, listTop, 402, listHeight]],
      ...(rowList ? [[5, 'RCTScrollView', null, [0, noteY, 402, 38]] as const] : []),
      ...(earlierButton ? [[at, 'RCTView', 'own-button', EARLIER_BUTTON] as const] : []),
      ...(under ? [[at, 'RCTView', under[1], under[2]] as const] : []),
      ...(raised
        ? ([
            [
              beside,
              raised.holder[0],
              null,
              [16, 489.67, 370, 33],
              undefined,
              raised.holder[1],
              raised.holder[2],
            ],
            [beside + 1, 'RCTView', 'raised', raised.frame, undefined, raised.zIndex],
          ] as Host[])
        : []),
      ...(noteZIndex === undefined ? [] : [[beside, 'RCTView', 'card', CARD] as const]),
      [
        at,
        'RCTView',
        'profile-note-0',
        moved([16, 529.67, 370, 38]),
        notePassesTouches,
        noteZIndex,
        notePosition,
      ],
      ...[...NOTE_HOSTS[state], ...addedHosts].map(
        ([depth, type, testID, frame, ...rest]): Host => [
          at + 1 + depth,
          type,
          testID,
          frame && moved(frame),
          ...rest,
        ],
      ),
      ...inRow.map((frame, n): Host => [at + 1, 'RCTView', `in-row-${n}`, frame]),
      ...(borderedField
        ? [[at + 1, 'RCTSinglelineTextInputView', 'bordered-field', borderedField] as const]
        : []),
      ...(nativeButton
        ? [[at + 1, 'RNCSegmentedControl', null, moved([26, 535, 350, 28])] as const]
        : []),
      ...(earlyBar && barPassesTouches !== 'in a layer'
        ? [[at, 'RCTView', null, earlyBar, barPassesTouches] as const]
        : []),
      ...(floating ? [[4, 'RCTView', 'floating', floating] as const] : []),
      ...(barPassesTouches === 'in a layer'
        ? []
        : over.map((frame, n): Host => {
            const own = barPassesTouches === 'none' ? 'none' : undefined;
            return [4, 'RCTView', `over-${n}`, frame, own];
          })),
      // The two full-screen layers drawn after the screen let touches through.
      [2, 'RCTView', null, FULL, 'none'],
      ...(earlyBar && barPassesTouches === 'in a layer'
        ? [[3, 'RCTView', null, earlyBar] as const]
        : []),
      ...(barPassesTouches === 'in a layer'
        ? over.map((frame, n): Host => [3, 'RCTView', `over-${n}`, frame])
        : []),
      [2, 'RCTView', null, FULL, 'box-none'],
      ...(backdrop
        ? [
            [2, 'RCTView', null, backdrop === 'unmeasured' ? null : FULL] as const,
            ...BACKDROPS[backdrop],
          ]
        : []),
    ];
  };
  const hostEvidence = () => {
    const listed = hosts();
    const path: number[] = [];
    const parents = listed.map(([depth], i) => {
      path.length = depth;
      path.push(i);
      return depth ? path[depth - 1] : null;
    });
    return {
      complete: true,
      hosts: listed.map(([, , testID, , pointerEvents, zIndex, place], order) => ({
        role: null,
        roleSource: 'none',
        capabilities: {},
        ...(testID ? { testID } : {}),
        ...(testID === boxOnly
          ? { pointerEvents: 'box-only' }
          : pointerEvents
            ? { pointerEvents }
            : {}),
        ...(typeof zIndex === 'number' ? { zIndex } : {}),
        ...(place === 'static' ? { positionStatic: true } : {}),
        ...(place === 'own layer' ? { ownLayer: true } : {}),
        ...(zIndex === 'unread' ? {} : { order }),
      })),
      typography: {
        version: 1,
        complete: true,
        durationMs: 1,
        coordinateSpace: 'window-points',
        nodes: listed.map(([, hostType, , frame], hostIndex) => ({
          hostIndex,
          parentHostIndex: parents[hostIndex],
          rootIndex: 0,
          hostType,
          ...(frame
            ? { rect: { x: frame[0], y: frame[1], width: frame[2], height: frame[3] } }
            : {}),
          text: { kind: hostType === 'RCTText' ? 'unsupported' : 'none' },
        })),
      },
    };
  };
  // Its rows beside the note, or under the row before them.
  const addState = (list: number) => {
    const above = [list];
    const listed: readonly Listed[] = [...RECORDED[state], ...addedRows];
    listed.forEach(([depth, type, testID, label, frame], i) => {
      above.length = depth + 1;
      // The short reading lists an untagged text once.
      const twice = depth > 0 && type === 'StaticText' && !listed[i - 1][2];
      const at = nodes.length;
      if (everyView || !twice) add(above[depth], type, moved(frame), testID, label);
      above.push(nodes.length > at ? at : above[depth]);
    });
  };
  rows.forEach(([from, type, testID, label, [, , width, height]], i) => {
    // Only the indicators' strips and thumbs measure 30 or 3 pt across.
    if (floating && [30, 3].includes(Math.min(width, height))) return;
    let parent = from === null ? null : placed.get(from)!;
    if (unlisted && i === note) parent = placed.get(app)!;
    if (bareKeyboard && i === keyboard) parent = placed.get(windowOf(keyboard))!;
    if (rowList && i === note) {
      add(parent, 'ScrollView', [0, noteY, 402, 38]);
      parent = nodes.length - 1;
    }
    if (i === note && raised) add(parent, 'Other', raised.frame, 'raised');
    if (i === note && noteZIndex !== undefined) add(parent, 'Other', CARD, 'card');
    if (i === note && earlierButton) add(parent, 'Button', EARLIER_BUTTON, 'own-button', 'Edit');
    if (i === note && under) add(parent, under[0], under[2], under[1]);
    if (i === note && earlyBar) add(parent, 'Other', earlyBar);
    placed.set(i, nodes.length);
    add(parent, type, placedFrame(i), testID, label);
    if (i === 0 && alertButton) {
      const [x, y, width, height] = alertButton;
      add(0, 'Window', rows[0][4]);
      add(1, 'Element(7)', [x - 16, y - 88, width + 32, height + 104], null, 'Name this note');
      add(2, 'Button', alertButton, null, 'OK');
    }
    if (i === note) {
      inRow.forEach((frame, n) => add(parent, 'Button', frame, `in-row-${n}`));
      if (borderedField) {
        const [x, y, width, height] = borderedField;
        add(parent, 'TextField', [x + 1, y + 1, width - 2, height - 2], 'bordered-field');
      }
      if (nativeButton) add(parent, 'Button', nativeButton, null, 'Week');
      addState(parent!);
      if (rowList) {
        add(parent, 'Other', [369, noteY, 30, 38], null, 'Vertical scroll bar, 1 page');
        add(parent, 'Other', [0, noteY + 5, 402, 30], null, 'Horizontal scroll bar, 1 page');
      }
      if (floating) add(placed.get(app)!, 'Button', floating, 'floating');
    }
    if (i === inputView)
      docked.forEach((frame, n) => add(placed.get(windowOf(i))!, 'Other', frame, `docked-${n}`));
  });
  over.forEach((frame, n) => add(placed.get(app)!, 'Other', frame, `over-${n}`));
  if (front) add(placed.get(app)!, 'Other', FULL);
  if (backdrop) {
    // iOS labels a view that holds a text with it.
    const label = backdrop === 'holding a text' ? 'Saving' : null;
    add(placed.get(app)!, 'Other', FULL, null, label);
    if (label) add(nodes.length - 1, 'StaticText', BACKDROP_TEXT, null, label);
  }
  return captureScreen({
    everyView,
    requirePrivateInputs: true,
    native: async () => ({
      nodes,
      truncated,
      normalizationDroppedNodes: 0,
      snapshotVerdict: { state: 'ok', nodeCount: nodes.length, refMapUpdated: true, reasons: [] },
      keyboardVisible: true,
    }),
    // A walk reads React's hosts with every view only.
    react: async () => (everyView && !noReact ? { hostEvidence: hostEvidence() } : {}),
  });
}
