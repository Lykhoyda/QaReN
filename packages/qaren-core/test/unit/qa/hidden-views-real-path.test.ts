// Intent: `✓ "X" is not on screen` reaches a verdict beside hidden mounted views, stays unsure beside one it cannot
// read, and never passes over words in plain sight that the phone's own list leaves out. Each case runs the injected program, the capture and the walk; nothing here sets which words the app
// compared.
import '../../helpers/private-tmp.ts';
import { ownClock } from '../../helpers/own-clock.ts';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { beforeEach, test, type TestContext } from 'node:test';
import vm from 'node:vm';
import { captureScreen } from '../../../dist/qa/capture.js';
import { ObservedPrivacy } from '../../../dist/qa/privacy.js';
import { parsePlan } from '../../../dist/qa/plan.js';
import { captureQaReact } from '../../../dist/qa/react-capture.js';
import { runPlan } from '../../../dist/qa/walker.js';
import { scriptedJudge, walker } from './judgment-fixtures.ts';
import { nativeCapture } from './platform-presence-fixtures.ts';
import { createSandbox } from '../helpers/inject-harness.js';

type Props = Record<string, unknown>;
type Rect = [number, number, number, number];
interface Fiber {
  tag: number;
  type: unknown;
  memoizedProps: unknown;
  stateNode: unknown;
  return: Fiber | null;
  child: Fiber | null;
  sibling: Fiber | null;
}
function fiber(tag: number, type: unknown, props: unknown, children: Fiber[] = []): Fiber {
  const node: Fiber = {
    tag,
    type,
    memoizedProps: props,
    stateNode: null,
    return: null,
    child: children[0] ?? null,
    sibling: null,
  };
  children.forEach((child, i) => {
    child.return = node;
    child.sibling = children[i + 1] ?? null;
  });
  return node;
}
const host = (
  type: string,
  props: Props = {},
  children: Fiber[] = [],
  rect: Rect = [10, 20, 200, 40],
): Fiber => {
  const node = fiber(5, type, props, children);
  node.stateNode = { measureInWindow: (cb: (...r: number[]) => void) => cb(...rect) };
  return node;
};
const text = (words: string, props: Props = {}, rect?: Rect) =>
  host('RCTText', props, [fiber(6, null, words)], rect);
const wrap = (props: Props, ...children: Fiber[]) =>
  fiber(0, { displayName: 'Card' }, props, children);
const hidden = (...children: Fiber[]) =>
  host('RCTView', { accessibilityElementsHidden: true }, children);
const ZERO: Rect = [10, 20, 0, 19.33];
const UNMEASURED: Rect = [10, 20, NaN, 19.33];

// React Native always sends one for a Pressable, with every key undefined.
const NO_VALUE = { max: undefined, min: undefined, now: undefined, text: undefined };
const pressable = (props: Props = {}, ...children: Fiber[]) =>
  host('RCTView', { accessibilityValue: { ...NO_VALUE }, ...props }, children);
const progress = (props: Props = {}) =>
  host('RCTView', {
    accessibilityRole: 'progressbar',
    accessibilityValue: { ...NO_VALUE, min: 0, max: 100, now: 40 },
    ...props,
  });
const tab = (props: Props, ...children: Fiber[]) => host('RNSTabsScreenIOS', props, children);
const tabs = (...screens: Fiber[]) => host('RNSTabsHostIOS', {}, screens);
const five = (props: Props = {}) =>
  ['Home', 'Plans', 'Claims', 'Inbox', 'Me'].map((title) => tab({ title, ...props }));

// The kinds of hidden view that real apps keep beneath a pushed screen, with made-up words.
const iosHome = (extra: Fiber[] = [], screens = five()) =>
  hidden(
    tabs(...screens),
    host('ViewManagerAdapter_ExpoGlassEffect_GlassView'),
    host('ViewManagerAdapter_ExpoLinearGradient'),
    pressable({ accessibilityLabel: 'Open inbox' }, text('Inbox')),
    wrap({ entering: {} }, text('Welcome back')),
    progress(),
    ...extra,
  );
const androidHome = (...extra: Fiber[]) =>
  hidden(
    host('AndroidHorizontalScrollView'),
    pressable({ accessibilityLabel: 'Open inbox' }, text('Inbox')),
    text('4,210', {}, ZERO),
    progress(),
    ...extra,
  );
const nested = () =>
  host(
    'RCTText',
    {},
    [host('RCTVirtualText', { testID: 'inner' }, [fiber(6, null, 'Sent')])],
    ZERO,
  );
const pushed = (...more: Fiber[]) =>
  host('RCTView', { testID: 'note-screen' }, [text('New note'), ...more]);

const checkOf = (words: string, anchor = 'note-screen') =>
  `1. Wait for "${anchor}"\n✓ "${words}" is not on screen\n`;
type Tree = () => Fiber[];

let move: (ms: number) => Promise<void>;
beforeEach((t) => {
  move = ownClock(t as TestContext);
});
// The app gives its read 1 s and the core gives the app 1.5 s. A busy computer used up both while many cases ran at
// once, so every case shares the test's clock, and one loop moves it: a loop per case would add their steps up.
async function settled<T>(work: Promise<T>): Promise<T> {
  let open = true;
  const close = () => {
    open = false;
  };
  work.then(close, close);
  // 25 ms is the core's wait between two looks at the app's read.
  for (let moves = 0; open && moves < 400; moves++) await move(25);
  assert.ok(!open, 'the cases were still open after 10 s of the test clock');
  return work;
}

// What the phone lists: its texts and views in one window, in pixels. A window of the app may stand alone there. A Key
// hangs from the Keyboard listed with it.
interface Listed {
  window: Rect;
  // Android alone sends one.
  scale?: number;
  anchor: string;
  nodes: Array<[type: string, label: string, identifier: string, rect: Rect, value?: string]>;
}

// One plan against one app: unless told otherwise the native tree holds only the pushed screen, as iOS and Android
// leave the rest out.
async function reasonOf(
  words: string,
  tree: Tree,
  platform?: 'ios' | 'android',
  listed?: Listed,
  privacy?: ObservedPrivacy,
) {
  const parsed = parsePlan(checkOf(words, listed?.anchor));
  assert.ok(parsed.blocks);
  const f = walker(
    [],
    scriptedJudge(() => assert.fail('an absence check needs no model')),
  );
  f.deps.platform = platform;
  f.deps.privacy = privacy;
  f.deps.captureScreen = (options) => {
    const roots = tree().map((root) => ({ current: root }));
    const sandbox = createSandbox();
    Object.assign(sandbox, {
      __REACT_DEVTOOLS_GLOBAL_HOOK__: {
        renderers: new Map([[1, {}]]),
        getFiberRoots: (id: number) => new Set(id === 1 ? roots : []),
      },
    });
    const client = {
      isConnected: true,
      withPrivateHelperWorld: async (operation: (evaluate: unknown) => unknown) =>
        operation(async (expression: string) => {
          const value = vm.runInContext(expression, sandbox);
          return JSON.parse(JSON.stringify(value));
        }),
    };
    const native = nativeCapture();
    const [app, front] = native.nodes;
    const box = ([x, y, width, height]: Rect) => ({ x, y, width, height });
    // An iOS alert opens once the Wait is done: a Wait never passes behind one.
    const absent = (options as { absent?: string })?.absent;
    const shownNodes = (listed?.nodes ?? []).filter(
      ([type]) => absent !== undefined || type !== 'Element(7)',
    );
    const keyboard = 2 + shownNodes.findIndex(([type]) => type === 'Keyboard');
    const nodes = (
      listed
        ? [
            { ...app, rect: { x: 0, y: 0, width: 1080, height: 2400 } },
            { ...front, type: 'Window', identifier: '', label: '', rect: box(listed.window) },
            ...shownNodes.map(([type, label, identifier, rect, value], at) => ({
              ...front,
              ref: `@n${at}`,
              parentIndex: type === 'Key' ? keyboard : 1,
              type,
              label,
              identifier,
              rect: box(rect),
              ...(value === undefined ? {} : { value }),
            })),
          ]
        : [
            app,
            {
              ...front,
              type: 'Other',
              identifier: 'note-screen',
              label: '',
              rect: box([10, 20, 200, 40]),
            },
            {
              ...front,
              ref: '@title',
              type: 'StaticText',
              identifier: undefined,
              label: 'New note',
              rect: box([10, 20, 200, 40]),
            },
          ]
    ).map(({ presence: _, ...node }, index) => ({ ...node, index }));
    return captureScreen({
      requirePrivateInputs: true,
      native: async () =>
        ({
          ...native,
          presenceCapture: undefined,
          nodes,
          ...(listed?.scale ? { pointScale: listed.scale } : {}),
          ...(platform === 'android' ? { toast: { state: 'absent' } } : {}),
          snapshotVerdict: { ...native.snapshotVerdict, nodeCount: nodes.length },
        }) as never,
      react: () =>
        captureQaReact(
          client as never,
          options?.platformPresence === true || options?.typography === true,
          absent,
          platform,
        ),
    });
  };
  const ledger = await runPlan(parsed.blocks, f.deps);
  const row = ledger.steps.filter((step) => step.line === 2).at(-1);
  if (row?.outcome === 'pass') return 'PASS';
  return row?.reason ?? ledger.failure?.error ?? '';
}
async function run(words: string, tree: Tree, platform?: 'ios' | 'android', listed?: Listed) {
  const reason = await reasonOf(words, tree, platform, listed);
  if (reason === 'PASS') return 'PASS';
  if (/still mounted, so it is not proven gone/.test(reason)) return 'mounted';
  if (/cannot read all words/.test(reason)) return /\((.*?)\)/.exec(reason)?.[1];
  if (/React's text/.test(reason)) return 'react';
  if (/is still on screen/.test(reason)) return 'FAIL';
  return `? ${reason}`;
}

const cases: Array<[name: string, words: string, tree: Tree, expected: string]> = [
  ['iOS home beneath a pushed screen', 'Report saved', () => [iosHome(), pushed()], 'PASS'],
  ['Android home beneath a pushed screen', 'Report saved', () => [androidHome(), pushed()], 'PASS'],
  ['a shown zero-width text', 'Report saved', () => [pushed(text('Sent', {}, ZERO))], 'PASS'],
  ['words of a zero-width text', 'Sent', () => [pushed(text('Sent', {}, ZERO))], 'mounted'],
  ['words of a hidden zero-width text', '4,210', () => [androidHome(), pushed()], 'mounted'],
  [
    'an animated zero-width text',
    'Report saved',
    () => [pushed(wrap({ animatedProps: {} }, text('Sent', {}, ZERO)))],
    'RCTText',
  ],
  [
    'words drawn inside a zero-size view',
    'Secret',
    () => [pushed(host('RCTView', { testID: 'details' }, [text('Secret')], ZERO))],
    'mounted',
  ],
  ['a testID inside a zero-width text', 'inner', () => [pushed(nested())], 'mounted'],
  ['a zero-width text of nested runs', 'Report saved', () => [pushed(nested())], 'PASS'],
  [
    'a spoken value on a zero-width text',
    'forty',
    () => [pushed(text('Sent', { accessibilityValue: { text: 'forty' } }, ZERO))],
    'mounted',
  ],
  ['words of a hidden text', 'Welcome', () => [iosHome(), pushed()], 'mounted'],
  ['words of a hidden label', 'Open', () => [iosHome(), pushed()], 'mounted'],
  ['a hidden tab title', 'Claims', () => [iosHome(), pushed()], 'mounted'],
  ['a badge', '3 new', () => [iosHome([], five({ badgeValue: '3 new' })), pushed()], 'mounted'],
  [
    'a spoken tab name',
    'Unread',
    () => [iosHome([], five({ tabBarItemAccessibilityLabel: 'Unread mail' })), pushed()],
    'mounted',
  ],
  [
    'a tab testID',
    'tab-inbox',
    () => [iosHome([], five({ tabBarItemTestID: 'tab-inbox' })), pushed()],
    'mounted',
  ],
  [
    'a tab that shows a system word',
    'Search',
    () => [iosHome([], [tab({ systemItem: 'search' })]), pushed()],
    'RNSTabsScreenIOS',
  ],
  [
    'a search tab without a title',
    'Search',
    () => [iosHome([], [tab({ tabRole: 'search', systemItem: 'none' })]), pushed()],
    'RNSTabsScreenIOS',
  ],
  [
    'a sixth tab, for which iOS adds its own',
    'More',
    () => [iosHome([], [...five(), tab({ title: 'Help' })]), pushed()],
    'RNSTabsHostIOS',
  ],
  ['a spoken number asked by number', '40', () => [hidden(progress()), pushed()], 'RCTView'],
  ['a spoken number asked by word', 'forty', () => [hidden(progress()), pushed()], 'PASS'],
  [
    'a spoken text',
    'forty',
    () => [hidden(pressable({ accessibilityValue: { text: 'forty percent' } })), pushed()],
    'mounted',
  ],
  [
    'a spoken value of an unknown kind',
    'forty',
    () => [hidden(pressable({ accessibilityValue: { text: { id: 1 } } })), pushed()],
    'RCTView',
  ],
  [
    'a hidden text found by a read cut short',
    'Welcome',
    () => [iosHome(), pushed(text('Sent', {}, UNMEASURED))],
    'mounted',
  ],
  [
    'nothing found by a read cut short',
    'Report saved',
    () => [iosHome(), pushed(text('Sent', {}, UNMEASURED))],
    'react',
  ],
  [
    'a read cut short beside a zero-width text',
    'Report saved',
    () => [pushed(text('Sent', {}, UNMEASURED), text('Sent', {}, ZERO))],
    'react',
  ],
  [
    'a hidden web view',
    'Report saved',
    () => [iosHome([host('RNCWebView')]), pushed()],
    'RNCWebView',
  ],
];

type Case = [
  name: string,
  words: string,
  tree: Tree,
  expected: string,
  platform?: 'ios' | 'android',
  listed?: Listed,
];
async function assertVerdicts(list: Case[]) {
  const seen = await settled(
    Promise.all(
      list.map(([, words, tree, , platform, listed]) => run(words, tree, platform, listed)),
    ),
  );
  const named = (value: (i: number) => string | undefined) =>
    Object.fromEntries(
      list.map(([name, , , , platform], i) => [`${platform ?? 'any'}: ${name}`, value(i)]),
    );
  assert.deepEqual(
    named((i) => seen[i]),
    named((i) => list[i][3]),
  );
}
const PLATFORMS = ['ios', 'android'] as const;

test('an absence check beside hidden views reaches its verdict through the real path', () =>
  assertVerdicts(cases));

const labelled = (...children: Fiber[]) =>
  host('RCTView', { accessible: true, accessibilityLabel: 'Order summary' }, children);
const accessible = (...children: Fiber[]) => host('RCTView', { accessible: true }, children);
const animated = (...children: Fiber[]) => wrap({ entering: {} }, ...children);
const field = (props: Props = {}) => host('RCTSinglelineTextInputView', { text: '', ...props });
const modal = () => host('RCTModalHostView', {}, [text('Small card')]);
const withIcon = (words: string) =>
  host('RCTText', {}, [fiber(6, null, words), host('RCTImageView')]);

// Every view here is in plain sight; the phone lists only the screen and its title.
const plain: Array<[name: string, words: string, front: () => Fiber]> = [
  ['behind a see-through modal', 'Teal banner', () => pushed(text('Teal banner'), modal())],
  ['in a labelled group', 'Amber total', () => pushed(labelled(text('Amber total')))],
  [
    'with its own spoken label',
    'Indigo line',
    () => pushed(text('Indigo line', { accessibilityLabel: 'Spoken line' })),
  ],
  [
    'on a labelled button',
    'Copper total',
    () => pushed(pressable({ accessibilityLabel: 'Open order' }, text('Copper total'))),
  ],
  [
    'a testID in a labelled group',
    'order-row',
    () => pushed(labelled(host('RCTView', { testID: 'order-row' }))),
  ],
];
test('words in plain sight that the phone does not list never pass as gone', () =>
  assertVerdicts(
    PLATFORMS.flatMap((platform) =>
      plain.flatMap(([name, words, front]): Case[] => [
        [name, words, () => [front()], 'mounted', platform],
        [`${name}, beside a hidden screen`, words, () => [iosHome(), front()], 'mounted', platform],
      ]),
    ),
  ));

const unreadable: Array<[name: string, words: string, front: () => Fiber, kind: string]> = [
  ['animated text', 'Copper total', () => labelled(animated(text('Copper total'))), 'RCTText'],
  [
    'capitals',
    'COPPER TOTAL',
    () => labelled(text('Copper total', { style: { textTransform: 'uppercase' } })),
    'RCTText',
  ],
  [
    'a transform',
    'Copper total',
    () => labelled(text('Copper total', { style: { transform: [{ rotate: '3deg' }] } })),
    'RCTText',
  ],
  [
    'shrink-to-fit',
    'Copper total',
    () => labelled(text('Copper total', { adjustsFontSizeToFit: true })),
    'RCTText',
  ],
  ['a text with an icon', 'Copper total', () => labelled(withIcon('Copper total')), 'RCTText'],
  [
    'a text over 4,096 characters',
    'Copper total',
    () => labelled(text(`${'word '.repeat(900)}Copper total`)),
    'RCTText',
  ],
  [
    'a text marked not accessible',
    'Copper total',
    () => animated(text('Copper total', { accessible: false })),
    'RCTText',
  ],
  ['a placeholder', 'Type here', () => accessible(field({ placeholder: 'Type here' })), 'mounted'],
  [
    'a refresh control title',
    'Pull to refresh',
    () => labelled(host('RCTRefreshControl', { title: 'Pull to refresh' })),
    'RCTRefreshControl',
  ],
  ['a web view', 'Terms', () => labelled(host('RNCWebView')), 'RNCWebView'],
];
const covered: typeof unreadable = [
  [
    'animated text behind a modal',
    'Teal banner',
    () => host('RCTView', {}, [animated(text('Teal banner')), modal()]),
    'RCTText',
  ],
  [
    'a native header behind a modal',
    'Orders',
    () => host('RCTView', {}, [host('RNSScreenStackHeaderConfig', { title: 'Orders' }), modal()]),
    'RNSScreenStackHeaderConfig',
  ],
  [
    'a native tab title behind a modal',
    'Billing',
    () => host('RCTView', {}, [tabs(tab({ title: 'Billing' })), modal()]),
    'RNSTabsScreenIOS',
  ],
  [
    'a native header that holds the modal',
    'Orders',
    () => host('RNSScreenStackHeaderConfig', { title: 'Orders' }, [modal()]),
    'RNSScreenStackHeaderConfig',
  ],
  [
    'a native tab that holds the modal',
    'Billing',
    () => tabs(tab({ title: 'Billing' }, modal())),
    'RNSTabsScreenIOS',
  ],
];
test('beside a hidden view, a shown view the phone may not list and QaReN cannot read keeps the check unsure', () => {
  const beside =
    (platform: 'ios' | 'android') =>
    ([name, words, front, kind]: (typeof unreadable)[number]): Case => [
      name,
      words,
      () => [iosHome(), pushed(front())],
      kind,
      platform,
    ];
  const [, words, front] = covered[0];
  return assertVerdicts([
    ...[...unreadable, ...covered].map(beside('ios')),
    ...covered.map(beside('android')),
    [
      'beside a text with no size and no hidden view',
      words,
      () => [pushed(front(), text('Sent', {}, ZERO))],
      'RCTText',
      'ios',
    ],
    [
      'animated text behind a full-window overlay',
      words,
      () => [
        iosHome(),
        pushed(animated(text(words)), host('RNSFullWindowOverlay', {}, [text('Offline')])),
      ],
      'RCTText',
      'ios',
    ],
  ]);
});

test('beside a hidden view, a screen the phone lists in full still passes for words that are nowhere', () => {
  const fronts: Array<[string, () => Fiber[]]> = [
    ['other plain words on a labelled button', () => [labelled(text('Copper total'))]],
    [
      'a button without a label whose text is animated',
      () => [pressable({}, animated(text('Save')))],
    ],
    [
      'a JavaScript stack screen',
      () => [animated(host('RCTView', {}, [text('Orders'), pressable({}, text('Save'))]))],
    ],
    [
      'an SVG icon in a labelled button',
      () => [labelled(host('RNSVGSvgView', {}, [host('RNSVGPath')]))],
    ],
    ['a field without a label', () => [field({ placeholder: 'Type here' })]],
    [
      'a modal and the development overlay over plain text',
      () => [text('Orders'), host('DebuggingOverlay'), modal()],
    ],
    ['a field inside the modal', () => [host('RCTModalHostView', {}, [field()])]],
  ];
  const passes = (name: string, front: () => Fiber[], platform: 'ios' | 'android'): Case => [
    name,
    'Report saved',
    () => [iosHome(), pushed(...front())],
    'PASS',
    platform,
  ];
  return assertVerdicts([
    ...PLATFORMS.flatMap((platform) =>
      fronts.map(([name, front]) => passes(name, front, platform)),
    ),
    // Android lists the texts and fields under a spoken label, so there the label alone leaves nothing unread.
    ...unreadable.map(([name, , front]) => passes(name, () => [front()], 'android')),
  ]);
});

// Intent: device QA found "Walnut deal" and "MAPLE OFFER" in plain sight behind an open React Native alert on Android
// passing as gone, and the same behind a date picker and a drop-down list. The frames, ids and
// classes of these three lists and of the `lab` texts are the ones those runs recorded, React's in points and Android's in
// pixels; the words are made up. Android listed no other window.
const alert: Listed = {
  window: [28, 978, 1024, 513],
  scale: 2.625,
  anchor: 'Lab question',
  nodes: [
    ['android.widget.TextView', 'Lab question', 'alert_title', [133, 1067, 814, 71]],
    ['android.widget.TextView', 'Keep it?', 'message', [70, 1159, 940, 57]],
    ['android.widget.Button', 'KEEP', 'button1', [810, 1296, 168, 142]],
  ],
};
const datePicker: Listed = {
  window: [120, 545, 840, 1379],
  scale: 2.625,
  anchor: 'Wed, Jan 15',
  nodes: [
    ['android.widget.TextView', '2031', 'date_picker_header_year', [204, 608, 138, 91]],
    ['android.widget.TextView', 'Wed, Jan 15', 'date_picker_header_date', [225, 678, 510, 105]],
  ],
};
const dropDown: Listed = {
  window: [28, 1023, 1024, 423],
  scale: 2.625,
  anchor: 'Plain row',
  nodes: [
    ['android.widget.CheckedTextView', 'Plain row', 'text1', [70, 1065, 940, 168]],
    ['android.widget.CheckedTextView', 'Extra row', 'text1', [70, 1236, 940, 168]],
  ],
};
const lab = (...more: Fiber[]) =>
  host('RCTView', { testID: 'lab-top' }, [
    text('Lab top ready', {}, [16, 88, 379.43, 24.76]),
    ...more,
  ]);
const touchable = () =>
  pressable({}, animated(text('Walnut deal', {}, [16, 169.52, 379.43, 24.76])));
const capitals = () =>
  text('Maple offer', { style: { textTransform: 'uppercase' } }, [16, 210.29, 379.43, 24.76]);

test("behind another window of the app, words the app cannot report never pass as gone, though the phone's list holds that window alone", () => {
  // A sheet that fills the screen: its frame says nothing about what it covers.
  const sheet = (...nodes: Listed['nodes']): Listed => ({
    window: [0, 0, 1080, 2400],
    scale: 2.625,
    anchor: 'Pick a date',
    nodes: [['android.widget.TextView', 'Pick a date', '', [42, 1500, 996, 63]], ...nodes],
  });
  const nativeSheet = () =>
    host('TrueSheetView', {}, [text('Sheet row', {}, [16, 600, 380, 24])], [0, 0, 411, 914]);
  const row = (name: string, words: string, front: () => Fiber[], kind: string, list: Listed) =>
    [name, words, () => [androidHome(), ...front()], kind, 'android', list] as Case;
  return assertVerdicts([
    row('a touchable behind an alert', 'Walnut deal', () => [lab(touchable())], 'RCTText', alert),
    row(
      'other words on a touchable there',
      'Report saved',
      () => [lab(touchableOpacity({}, text('Walnut deal')))],
      'RCTText',
      alert,
    ),
    row('capitals behind an alert', 'MAPLE OFFER', () => [lab(capitals())], 'RCTText', alert),
    row(
      'a touchable behind a date picker',
      'Walnut deal',
      () => [lab(touchable())],
      'RCTText',
      datePicker,
    ),
    row(
      'capitals behind a drop-down list',
      'MAPLE OFFER',
      () => [lab(capitals())],
      'RCTText',
      dropDown,
    ),
    row(
      'plain words behind an alert',
      'Juniper banner',
      () => [lab(text('Juniper banner', {}, [16, 128.76, 379.43, 24.76]))],
      'mounted',
      alert,
    ),
    row(
      'a view of the app that shares the message id of the alert',
      'Walnut deal',
      () => [lab(touchable(), host('RCTView', { testID: 'message' }, [], [0, 300, 411, 200]))],
      'RCTText',
      alert,
    ),
    row(
      'words of a modal behind an alert',
      'Walnut deal',
      () => [lab(), host('RCTModalHostView', {}, [touchable()])],
      'RCTText',
      alert,
    ),
    row('behind a full sheet', 'Walnut deal', () => [lab(touchable())], 'RCTText', sheet()),
    row(
      'behind a native sheet that holds views of the app',
      'Walnut deal',
      () => [lab(touchable()), nativeSheet()],
      'RCTText',
      sheet(['android.widget.TextView', 'Sheet row', '', [42, 1575, 998, 63]]),
    ),
  ]);
});

test('beside a hidden view on Android, a listed window of the app settles the words nobody shows', () => {
  // As recorded: Android's list holds this screen 132 px lower than React measures it, so a position proves nothing.
  const listed = (...nodes: Listed['nodes']): Listed => ({
    window: [0, 0, 1080, 2400],
    scale: 2.625,
    anchor: 'Lab top ready',
    nodes: [
      ['android.widget.TextView', 'Lab top ready', '', [42, 363, 996, 65]],
      ['android.widget.TextView', 'Walnut deal', '', [42, 577, 996, 65]],
      ['android.widget.TextView', 'MAPLE OFFER', '', [42, 684, 996, 65]],
      ...nodes,
    ],
  });
  const tree = () => [androidHome(), lab(touchable(), capitals())];
  return assertVerdicts([
    ['an ordinary screen', 'Report saved', tree, 'PASS', 'android', listed()],
    [
      'an ordinary screen under the keyboard',
      'Report saved',
      tree,
      'PASS',
      'android',
      listed(['Keyboard', '', '', [0, 1600, 1080, 800]]),
    ],
  ]);
});

// Intent: "Bronze total" passed as not on screen while a TouchableOpacity spoken as something else drew it in plain
// sight and nothing was hidden. As in React Native, the composite holds onPress and its host onClick.
const control = (props: Props, ...children: Fiber[]) =>
  wrap(
    { onPress: () => undefined, ...props },
    pressable({ onClick: () => undefined, ...props }, ...children),
  );
const touchableOpacity = (props: Props, ...children: Fiber[]) =>
  wrap(
    { onPress: () => undefined, ...props },
    animated(pressable({ onClick: () => undefined, ...props }, ...children)),
  );
const SPOKEN = { accessibilityLabel: 'Open order' };
const uppercase = () => text('Copper total', { style: { textTransform: 'uppercase' } });

test('with nothing hidden, words drawn on a control spoken under another label never pass as gone', () => {
  const shown = (name: string, words: string, front: () => Fiber, expected = 'mounted'): Case => [
    name,
    words,
    () => [pushed(front())],
    expected,
    'ios',
  ];
  const words = 'Copper total';
  return assertVerdicts([
    shown(
      'capitals quoted as drawn',
      'COPPER TOTAL',
      () => control(SPOKEN, uppercase()),
      'RCTText',
    ),
    shown('capitals quoted as written', words, () => control(SPOKEN, uppercase())),
    shown('animated text in a Pressable', words, () => control(SPOKEN, animated(text(words)))),
    shown('a TouchableOpacity', words, () => touchableOpacity(SPOKEN, text(words))),
    shown('a text with an icon', words, () => control(SPOKEN, withIcon(words))),
    shown('a Pressable on a JavaScript stack screen', words, () =>
      animated(host('RCTView', {}, [control(SPOKEN, text(words))])),
    ),
    shown('plain words split over two texts', words, () =>
      control(SPOKEN, text('Copper'), text('total')),
    ),
    // The app joins the strings of one text with a space.
    shown(
      'a price split inside one text',
      '$5',
      () =>
        touchableOpacity(SPOKEN, host('RCTText', {}, [fiber(6, null, 'US$'), fiber(6, null, '5')])),
      'RCTText',
    ),
    ...PLATFORMS.map(
      (platform): Case => [
        'animated words on a control without a label behind a see-through modal',
        words,
        () => [pushed(touchableOpacity({}, text(words)), modal())],
        'mounted',
        platform,
      ],
    ),
  ]);
});

test('with nothing hidden, a control keeps the pass unless it may hold the words and be missing from the list', () => {
  // Android's list of the screen `lab` draws, without the control; React measures lab-top at 200 by 40 points.
  const list = (top: Rect): Listed => ({
    window: [0, 0, 1080, 2400],
    scale: 2.625,
    anchor: 'Lab top ready',
    nodes: [
      ['android.view.ViewGroup', '', 'lab-top', top],
      ['android.widget.TextView', 'Lab top ready', '', [42, 363, 500, 65]],
    ],
  });
  const clippedRow = () => [lab(touchableOpacity({}, text('Walnut deal')))];
  return assertVerdicts([
    [
      'other words on a labelled TouchableOpacity',
      'Report saved',
      () => [pushed(touchableOpacity(SPOKEN, text('Copper total')))],
      'PASS',
      'ios',
    ],
    [
      'words inside a longer word',
      'Me',
      () => [pushed(touchableOpacity({ accessibilityLabel: 'Start page' }, text('Home')))],
      'PASS',
      'ios',
    ],
    [
      'a control without a label in a closed sheet, beside a labelled web view',
      'Copper total',
      () => [
        pushed(
          animated(host('RCTView', {}, [touchableOpacity({}, text('Copper total'))])),
          labelled(host('RNCWebView')),
        ),
      ],
      'PASS',
      'ios',
    ],
    [
      'a control the phone leaves out of a window it lists',
      'Walnut deal',
      clippedRow,
      'PASS',
      'android',
      list([26, 53, 525, 105]),
    ],
    // The known price: without one view listed at its size, QaReN cannot tell whether that window is listed.
    [
      'a control the phone leaves out of a window with no view listed at its size',
      'Walnut deal',
      clippedRow,
      'mounted',
      'android',
      list([26, 53, 300, 60]),
    ],
  ]);
});

// Intent: on an iPhone one view with a testID and no height, such as a pull-to-refresh control at rest, left every
// "not on screen" check unsure. The views inside such a view can still draw, so one nobody can read keeps the doubt.
const NO_HEIGHT: Rect = [0, 116, 402, 0];
const refreshControl = (props: Props = {}) =>
  host('RCTRefreshControl', { testID: 'list-refresh', ...props }, [], NO_HEIGHT);
const list = (...more: Fiber[]) =>
  host('RCTScrollView', { testID: 'list' }, [
    ...more,
    host('RCTScrollContentView', {}, [text('Payment received')]),
  ]);
const strip = (...children: Fiber[]) => host('RCTView', { testID: 'strip' }, children, NO_HEIGHT);
const flatField = (props: Props) =>
  host('RCTSinglelineTextInputView', { testID: 'note-field', ...props }, [], NO_HEIGHT);

test('on iOS a view with a testID and no height settles for words that are nowhere, and never hides words', () => {
  const shown = (name: string, words: string, expected: string, ...front: Fiber[]): Case => [
    name,
    words,
    () => [pushed(...front)],
    expected,
    'ios',
  ];
  return assertVerdicts([
    shown('a refresh control', 'Report saved', 'PASS', list(refreshControl())),
    [
      'a refresh control of a hidden list',
      'Report saved',
      () => [hidden(list(refreshControl())), pushed()],
      'PASS',
      'ios',
    ],
    shown(
      'beside a text without a size',
      'Report saved',
      'PASS',
      list(refreshControl()),
      text('Sent', {}, ZERO),
    ),
    shown(
      'the title of a refresh control',
      'Pull to refresh',
      'mounted',
      list(refreshControl({ title: 'Pull to refresh' })),
    ),
    shown('its own testID', 'list-refresh', 'mounted', list(refreshControl())),
    shown('plain words inside it', 'Copper total', 'mounted', strip(text('Copper total'))),
    shown(
      'animated words inside it',
      'Copper total',
      'RCTText',
      strip(animated(text('Copper total'))),
    ),
    shown('a web view inside it', 'Terms', 'RNCWebView', strip(host('RNCWebView'))),
    shown(
      'a web view inside it, beside a text without a size',
      'Terms',
      'RNCWebView',
      strip(host('RNCWebView')),
      text('Sent', {}, ZERO),
    ),
    shown(
      'a labelled web view beside it',
      'Terms',
      'RNCWebView',
      strip(),
      labelled(host('RNCWebView')),
    ),
    shown(
      'the placeholder of a field without a height',
      'Type here',
      'mounted',
      flatField({ text: '', placeholder: 'Type here' }),
    ),
    shown(
      'the typed text of a field without a height',
      'Call the bank',
      'RCTSinglelineTextInputView',
      flatField({ text: 'Call the bank' }),
    ),
    shown(
      'a view that React could not measure',
      'Report saved',
      'react',
      host('RCTView', { testID: 'strip' }, [], UNMEASURED),
    ),
  ]);
});

// Intent: the rule above must bring no wrong pass. On an iPhone simulator an icon and an icon button, drawn 28 by 28
// points in a view of height 0, with or without a testID, were missing from the phone's list, and a check that their
// label is not on screen passed. So did a check for SVG text in plain sight beside a pull-to-refresh control. The app
// reports no label, no spoken value and no SVG text, so the check must stay unsure.
const DECLINED = { accessible: true, accessibilityLabel: 'Card declined' };
const ICON: Rect = [20, 160, 28, 28];
const icon = (props: Props = {}) =>
  host('RCTView', { ...DECLINED, accessibilityRole: 'image', ...props }, [], ICON);
const pressableAt = (rect: Rect, props: Props, ...children: Fiber[]) =>
  host('RCTView', { accessibilityValue: NO_VALUE, ...props }, children, rect);
const button = (rect: Rect, ...children: Fiber[]) =>
  pressableAt(rect, { ...DECLINED, accessibilityRole: 'button' }, ...children);
const flat = (props: Props, ...inside: Fiber[]) => host('RCTView', props, inside, NO_HEIGHT);
const besideControl = (name: string, words: string, expected: string, ...more: Fiber[]): Case => [
  name,
  words,
  () => [pushed(list(refreshControl()), ...more)],
  expected,
  'ios',
];

test('on iOS what the phone may leave out of its list keeps the check unsure beside a view with a testID and no size', () => {
  // On an iOS 26.5 simulator the phone listed the page's heading, but neither its aria-hidden paragraph "Card declined"
  // nor "Card expired", drawn on a canvas. Both were in sight.
  const PAGE: Rect = [20, 160, 362, 100];
  const heading: Listed = {
    window: [0, 0, 402, 874],
    anchor: 'note-screen',
    nodes: [
      ['Other', '', 'note-screen', [10, 20, 200, 40]],
      ['WebView', '', '', PAGE],
      ['StaticText', 'Statement', '', [28, 168, 80, 20]],
    ],
  };
  const webPage = (name: string, words: string): Case => [
    name,
    words,
    () => [pushed(list(refreshControl()), host('RNCWebView', {}, [], PAGE))],
    'RNCWebView',
    'ios',
    heading,
  ];
  return assertVerdicts([
    webPage('words a web page hides from accessibility', 'Card declined'),
    webPage('words a web page draws on a canvas', 'Card expired'),
    webPage('words that are nowhere, beside a web page', 'Report saved'),
    [
      'an icon in the view with the testID',
      'Card declined',
      () => [pushed(strip(icon()))],
      'mounted',
      'ios',
    ],
    [
      'an icon button in the view with the testID',
      'Card declined',
      () => [pushed(strip(button(ICON, host('RCTView'))))],
      'mounted',
      'ios',
    ],
    besideControl(
      'an icon in a view without a testID',
      'Card declined',
      'mounted',
      flat({}, icon()),
    ),
    besideControl(
      'an icon button in a view without a testID',
      'Card declined',
      'mounted',
      flat({}, button(ICON, host('RCTView'))),
    ),
    besideControl(
      'an icon button without a height of its own',
      'Card declined',
      'mounted',
      button(NO_HEIGHT, host('RCTView', {}, [], ICON)),
    ),
    besideControl(
      'an icon button without a height of its own, its icon hidden from accessibility',
      'Card declined',
      'mounted',
      button(NO_HEIGHT, host('RCTView', { accessibilityElementsHidden: true }, [], ICON)),
    ),
    besideControl(
      'a spoken value in a view without a height',
      'forty',
      'mounted',
      flat({}, host('RCTView', { accessible: true, accessibilityValue: { text: 'forty' } })),
    ),
    besideControl(
      'an animated text in a view without a height',
      'Copper total',
      'RCTText',
      flat({}, animated(text('Copper total'))),
    ),
    besideControl(
      'a text in capitals in a view without a height',
      'COPPER TOTAL',
      'RCTText',
      flat({}, uppercase()),
    ),
    besideControl(
      'words split over two texts in a view without a height',
      'Copper total',
      'RCTText',
      flat({}, text('Copper'), text('total')),
    ),
    besideControl(
      'SVG text in plain sight',
      'Copper total',
      'RNSVGText, RNSVGTSpan',
      host('RNSVGSvgView', {}, [
        host('RNSVGText', {}, [host('RNSVGTSpan', { content: 'Copper total' })]),
      ]),
    ),
    besideControl(
      'an icon inside a labelled card',
      'Card declined',
      'mounted',
      host('RCTView', { accessible: true, accessibilityLabel: 'Payment' }, [icon()]),
    ),
    besideControl(
      'a label on a plain view inside a labelled card',
      'Card declined',
      'mounted',
      host('RCTView', { accessible: true, accessibilityLabel: 'Payment' }, [
        host('RCTView', { accessibilityLabel: 'Card declined' }),
      ]),
    ),
    besideControl(
      'a text with a label of its own inside a labelled card',
      'Card declined',
      'mounted',
      host('RCTView', { accessible: true, accessibilityLabel: 'Payment' }, [
        text('Paid', { accessibilityLabel: 'Card declined' }),
      ]),
    ),
    besideControl(
      'a spoken value inside a labelled card',
      'forty',
      'mounted',
      host('RCTView', { accessible: true, accessibilityLabel: 'Payment' }, [
        host('RCTView', { accessible: true, accessibilityValue: { text: 'forty' } }),
      ]),
    ),
    besideControl('an icon behind an open modal', 'Card declined', 'mounted', icon(), modal()),
    besideControl(
      'a label in a closed panel',
      'Card declined',
      'mounted',
      flat({ style: { overflow: 'hidden' } }, icon()),
    ),
    besideControl(
      'an animated text in a closed panel',
      'Copper total',
      'RCTText',
      flat({ style: { overflow: 'hidden' } }, animated(text('Copper total'))),
    ),
  ]);
});

// The keyboard an iPhone 17 simulator, iOS 26.5, listed over the Test App's Profile screen.
const recordedKeyboard = (): Listed['nodes'] => {
  const rows: Array<[number | null, string, string | null, string | null, Rect, boolean]> =
    JSON.parse(
      readFileSync(
        new URL('../../fixtures/keyboard-cover/ios-profile.json', import.meta.url),
        'utf8',
      ),
    ).wait;
  return rows
    .filter(([, type, , , rect]) => (type === 'Keyboard' || type === 'Key') && rect[2] > 0)
    .map(([, type, id, label, rect]) => [type, label ?? '', id ?? '', rect]);
};

// Intent: beside a pull-to-refresh control with a testID the check passed for "Copper total" in sight, drawn as two texts
// in a labelled group, because no single text holds it; before, that control kept every such check unsure. QaReN does
// not know where the app draws each text, so their order settles nothing. A text hidden from accessibility is still
// drawn. iOS lists each key of its keyboard with the letter as its label, and those are no text of the app.
test('on iOS words split over texts keep the check unsure beside a view with a testID and no size', () => {
  const group = (...texts: string[]) => labelled(...texts.map((words) => text(words)));
  const split = (name: string, words: string, expected: string, ...texts: string[]) =>
    besideControl(name, words, expected, group(...texts));
  const total: Listed = {
    window: [0, 0, 402, 874],
    anchor: 'note-screen',
    nodes: [
      ['Other', '', 'note-screen', [10, 20, 200, 40]],
      ['StaticText', 'total', '', [90, 160, 60, 20]],
    ],
  };
  return assertVerdicts([
    split('two texts', 'Copper total', 'split', 'Copper ', 'total'),
    split(
      'two texts drawn in the other order',
      'Copper total',
      'split',
      'total due',
      'Pure Copper',
    ),
    split('three texts', 'Copper total due', 'split', 'due', 'Copper', 'total'),
    split('a line break inside one text', 'Copper total', 'split', 'Copper\ntotal'),
    [
      'a text and one that only the phone lists',
      'Copper total',
      () => [pushed(list(refreshControl()), text('Copper'), animated(text('total')))],
      'split',
      'ios',
      total,
    ],
    split('only the first of the words', 'Copper total', 'PASS', 'Copper', 'amount'),
    split('only the last of the words', 'Copper total', 'PASS', 'Silver', 'total'),
    split('the words with another one between them', 'Copper total due', 'PASS', 'Copper', 'due'),
    besideControl(
      'two texts, one of them hidden from accessibility',
      'Copper total',
      'split',
      hidden(text('Copper')),
      group('total'),
    ),
    besideControl(
      'two texts, both hidden from accessibility',
      'Copper total',
      'split',
      labelled(hidden(text('Copper'), text('total'))),
    ),
    [
      'words that the keys of an open keyboard could spell',
      'report saved',
      () => [pushed(list(refreshControl()))],
      'PASS',
      'ios',
      {
        window: [0, 0, 402, 874],
        anchor: 'note-screen',
        nodes: [['Other', '', 'note-screen', [10, 20, 200, 40]], ...recordedKeyboard()],
      },
    ],
    [
      'two texts while every view with a testID has a size',
      'Copper total',
      () => [iosHome(), pushed(group('Copper', 'total'))],
      'PASS',
      'ios',
    ],
  ]);
});

// Intent: beside a pull-to-refresh control with a testID the check passed for words that stood behind a hand-made dialog
// or a native sheet, where iOS may leave them out of its list; before, that control kept every such check unsure. The
// marks are the props React Native 0.85 and react-native-screens 4 hand their native views. On an iOS 26.5 simulator it
// also passed for words in sight above an open share sheet, of whose page the phone listed nothing, and for words behind
// a button's text that was itself marked as modal. QaReN cannot tell that mark from "Saved" in "Unsaved changes".
test('on iOS a view that takes what stands behind it off the list keeps the check unsure beside a view with a testID and no size', () => {
  const dialog = (props: Props = { accessibilityViewIsModal: true }) =>
    host('RCTView', {}, [host('RCTView', props, [text('Small card')])]);
  const sheet = (type: string, stackPresentation: string) =>
    host('RNSScreenStack', {}, [host(type, { stackPresentation }, [text('Small card')])]);
  // QaReN's iOS runner sends an alert of the app as type 7.
  const iosAlert: Listed = {
    window: [0, 0, 402, 874],
    anchor: 'note-screen',
    nodes: [
      ['Other', '', 'note-screen', [10, 20, 200, 40]],
      ['Element(7)', 'Discard draft?', '', [66, 360, 270, 154]],
      ['Button', 'Keep', '', [82, 460, 238, 44]],
    ],
  };
  const shareSheet: Listed = {
    window: [0, 0, 402, 874],
    anchor: 'Reminders',
    nodes: [
      ['Cell', 'Reminders', 'shareCell', [33, 618, 70, 92]],
      ['StaticText', 'Reminders', 'cellTitleLabel', [38, 694, 60, 15]],
      ['Cell', 'Copy', 'actionGroupCell', [33, 742, 70, 92]],
      ['StaticText', 'Copy', 'cellTitleLabel', [54, 818, 29, 15]],
    ],
  };
  const underShareSheet = (
    name: string,
    words: string,
    expected: string,
    ...more: Fiber[]
  ): Case => [
    name,
    words,
    () => [pushed(list(refreshControl()), ...more)],
    expected,
    'ios',
    shareSheet,
  ];
  const nowhere = (name: string, expected: string, ...more: Fiber[]) =>
    besideControl(name, 'Report saved', expected, ...more);
  // As React Navigation shows a filter sheet: it hides the whole screen behind the sheet from accessibility.
  const filters = () =>
    host('RNSScreenStack', {}, [
      host('RNSModalScreen', { stackPresentation: 'formSheet' }, [
        pushed(pressableAt([20, 160, 200, 40], { accessible: true, accessibilityLabel: 'Apply' })),
      ]),
    ]);
  const overHidden = (name: string, expected: string, ...more: Fiber[]): Case => [
    name,
    'Card declined',
    () => [hidden(list(refreshControl())), ...more],
    expected,
    'ios',
  ];
  return assertVerdicts([
    besideControl('an icon behind a dialog', 'Card declined', 'mounted', icon(), dialog()),
    besideControl(
      'an animated text behind a dialog',
      'Copper total',
      'RCTView',
      animated(text('Copper total')),
      dialog(),
    ),
    besideControl(
      'a text in capitals behind a dialog',
      'COPPER TOTAL',
      'RCTView',
      uppercase(),
      dialog(),
    ),
    nowhere('a dialog marked by aria-modal', 'RCTView', dialog({ 'aria-modal': true })),
    nowhere(
      'a dialog without a height, with a testID',
      'RCTView',
      host('RCTView', { testID: 'dialog', accessibilityViewIsModal: true }, [], NO_HEIGHT),
    ),
    [
      'an icon behind an alert',
      'Card declined',
      () => [pushed(list(refreshControl()), icon())],
      'mounted',
      'ios',
      iosAlert,
    ],
    nowhere(
      'a text on a control marked as modal',
      'RCTText',
      control({}, text('Wait', { accessibilityViewIsModal: true })),
    ),
    nowhere(
      'an animated text marked as modal',
      'RCTText',
      animated(text('Wait', { accessibilityViewIsModal: true })),
    ),
    besideControl(
      'an icon beside a text marked as modal on the same control',
      'Card declined',
      'mounted',
      touchableOpacity(
        { accessible: false },
        text('Please wait', { accessibilityViewIsModal: true }),
        icon(),
      ),
    ),
    besideControl(
      'a longer word on a control',
      'Saved',
      'RCTText',
      touchableOpacity({}, text('Unsaved changes')),
    ),
    underShareSheet('an icon above a share sheet', 'Card declined', 'mounted', icon()),
    underShareSheet(
      'an animated text above a share sheet',
      'Copper total',
      'page',
      animated(text('Copper total')),
    ),
    underShareSheet('words that are nowhere while a share sheet is open', 'Report saved', 'page'),
    nowhere('a native sheet', 'RNSModalScreen', sheet('RNSModalScreen', 'formSheet')),
    nowhere('a contained native modal', 'RNSScreen', sheet('RNSScreen', 'containedModal')),
    nowhere('a pushed native screen', 'PASS', sheet('RNSScreen', 'push')),
    nowhere('a dialog that lost its mark', 'PASS', dialog({ accessibilityViewIsModal: false })),
    nowhere('a dialog on a hidden screen', 'PASS', hidden(dialog())),
    overHidden('a sheet over a hidden list', 'PASS', filters()),
    overHidden('a sheet over a hidden list and a label in sight', 'mounted', icon(), filters()),
    overHidden(
      'a sheet over a hidden list and a native header title in sight',
      'mounted',
      host('RNSScreenStackHeaderConfig', { title: 'Card declined' }),
      filters(),
    ),
    overHidden(
      'the title of the native tab around a sheet',
      'mounted',
      tabs(tab({ title: 'Card declined' }, filters())),
    ),
    [
      'a dialog while every view with a testID has a size',
      'Report saved',
      () => [iosHome(), pushed(dialog())],
      'PASS',
      'ios',
    ],
    [
      'an alert while every view with a testID has a size',
      'Report saved',
      () => [iosHome(), pushed()],
      'PASS',
      'ios',
      iosAlert,
    ],
    [
      'a share sheet while every view with a testID has a size',
      'Report saved',
      () => [iosHome(), pushed()],
      'PASS',
      'ios',
      shareSheet,
    ],
  ]);
});

// Intent: the doubt above must cost no ordinary screen its answer. The Test App keeps a closed bottom sheet, a labelled
// view without a height and with nothing in it; the other screens are common ones on which the check passed before.
test('on iOS words that are nowhere still pass beside what the phone lists or does not draw', () => {
  const spoken = { accessible: true };
  return assertVerdicts([
    besideControl(
      'a closed bottom sheet',
      'Card declined',
      'PASS',
      flat({ accessible: true, accessibilityLabel: 'Bottom sheet' }),
    ),
    besideControl(
      'views that say nothing in a view without a height',
      'Card declined',
      'PASS',
      flat({}, host('RCTView', {}, [host('RNSVGPath')])),
    ),
    besideControl(
      'a labelled view that clips what it holds',
      'Copper total',
      'PASS',
      flat({ ...DECLINED, style: { overflow: 'hidden' } }, host('RCTView')),
    ),
    besideControl(
      'an empty container in a view without a height',
      'Card declined',
      'PASS',
      flat({}, flat({})),
    ),
    besideControl(
      'a closed panel with plain texts',
      'Card declined',
      'PASS',
      flat({ style: { overflow: 'hidden' } }, text('Delivery', spoken), text('Tomorrow', spoken)),
    ),
    besideControl(
      'a modal opened from a view without a height',
      'Card declined',
      'PASS',
      flat(
        {},
        host('RCTModalHostView', {}, [
          host('RCTView', {}, [
            text('Delete this note', spoken),
            pressableAt([20, 160, 200, 40], { ...spoken, accessibilityLabel: 'Keep' }),
          ]),
        ]),
      ),
    ),
    besideControl('an icon in plain sight', 'Copper total', 'PASS', icon()),
    besideControl(
      'other words on a control in plain sight',
      'Card declined',
      'PASS',
      touchableOpacity({}, text('Unsaved changes')),
    ),
    [
      'no view with a testID lacks a size',
      'Copper total',
      () => [iosHome(), pushed(flat({}, icon()))],
      'PASS',
      'ios',
    ],
  ]);
});

// Intent: beside a view with a testID and no size, words that a field, a switch, a native header or a refresh control
// has of its own must never pass as gone: on an iOS 26.5 simulator the phone listed a field without the grey
// placeholder in it. A notification over its list has an empty reply field in sight, and many lists have a search field
// with a label above them: there a check for words that are nowhere must still pass.
test('on iOS the app answers for the own words of a field, a switch, a native header or a refresh control beside a view with a testID and no size', () => {
  const field = (props: Props) =>
    host('RCTSinglelineTextInputView', { testID: 'reply', accessible: true, ...props });
  const empty = { text: '', value: '' };
  const FIELD = 'RCTSinglelineTextInputView';
  const HEADER = 'RNSScreenStackHeaderConfig';
  const spoken = (words: string) =>
    host('RCTSwitch', { accessibilityValue: { ...NO_VALUE, text: words } });
  return assertVerdicts([
    besideControl(
      'the placeholder of a field',
      'Card declined',
      'mounted',
      field({ ...empty, placeholder: 'Card declined' }),
    ),
    besideControl(
      'words typed into a field',
      'Card declined',
      FIELD,
      field({ text: 'Card declined', value: 'Card declined', placeholder: 'Write a reply...' }),
    ),
    besideControl(
      'a field whose typed words only the phone holds',
      'Card declined',
      FIELD,
      field({ text: '', placeholder: 'Write a reply...' }),
    ),
    [
      'words typed into the only view that is accessible',
      'Card declined',
      () => [pushed(strip(), field({ text: 'Card declined', value: 'Card declined' }))],
      FIELD,
      'ios',
    ],
    besideControl(
      'an empty field with another placeholder',
      'Card declined',
      'PASS',
      field({ ...empty, placeholder: 'Write a reply...' }),
    ),
    besideControl(
      'an empty search field with a label of its own',
      'Card declined',
      'PASS',
      field({ ...empty, accessibilityLabel: 'Search orders', placeholder: 'Search' }),
    ),
    besideControl(
      'the placeholder of a field with another label',
      'Card declined',
      'mounted',
      field({ ...empty, accessibilityLabel: 'Status', placeholder: 'Card declined' }),
    ),
    besideControl(
      'a number as the label of a field',
      '4210',
      FIELD,
      field({ ...empty, 'aria-label': 4210 }),
    ),
    besideControl(
      'an empty field inside a view with a label',
      'Card declined',
      FIELD,
      host('RCTView', { accessibilityLabel: 'Reply' }, [field({ ...empty, accessible: false })]),
    ),
    besideControl(
      'the spoken value of a switch',
      'Card declined',
      'mounted',
      spoken('Card declined'),
    ),
    besideControl('a switch with another value', 'Card declined', 'PASS', spoken('Paused')),
    besideControl(
      'the title of an open refresh control',
      'Card declined',
      'mounted',
      host('RCTRefreshControl', { title: 'Card declined' }),
    ),
    besideControl(
      'an open refresh control with another title',
      'Card declined',
      'PASS',
      host('RCTRefreshControl', { title: 'Loading' }),
    ),
    besideControl(
      'the title of a native header',
      'My cards',
      'mounted',
      host(HEADER, { title: 'My cards' }),
    ),
    besideControl(
      'a native header with another title',
      'Card declined',
      'PASS',
      host(HEADER, { title: 'My cards' }),
    ),
  ]);
});

// Intent: words that a view in plain sight speaks as its value must never pass as gone beside a view with a testID and
// no size. An iOS 26.5 simulator listed such a view with its label and its value; the app sends no answer for one.
test('on iOS a listed spoken value beside a view with a testID and no size keeps the check unsure when it holds the words', () => {
  const bar = () =>
    host('RCTView', {
      accessible: true,
      accessibilityLabel: 'Upload',
      accessibilityValue: { ...NO_VALUE, text: '3 of 8 photos sent' },
    });
  const UNNAMED = { value: '', placeholder: 'Write a reply...' };
  const REPLY = { testID: 'reply', ...UNNAMED };
  const reply = () =>
    fiber(0, { displayName: 'TextInput' }, REPLY, [
      host('RCTSinglelineTextInputView', { ...REPLY, text: '' }),
    ]);
  const listing = (...nodes: Listed['nodes']): Listed => ({
    window: [0, 0, 402, 874],
    anchor: 'note-screen',
    nodes: [
      ['Other', '', 'note-screen', [10, 20, 200, 40]],
      ['StaticText', 'New note', '', [10, 20, 200, 40]],
      ...nodes,
    ],
  });
  const beside = (
    name: string,
    words: string,
    expected: string,
    view: () => Fiber,
    ...nodes: Listed['nodes']
  ): Case => [
    name,
    words,
    () => [pushed(list(refreshControl()), view())],
    expected,
    'ios',
    listing(...nodes),
  ];
  const listedBar: Listed['nodes'][number] = [
    'Other',
    'Upload',
    '',
    [10, 20, 200, 40],
    '3 of 8 photos sent',
  ];
  // A switch that the app draws from a plain view. QaReN shows React's true as its value, not the words the phone lists.
  const alerts = () =>
    control({
      accessible: true,
      testID: 'alerts',
      accessibilityRole: 'switch',
      accessibilityLabel: 'Alerts',
      accessibilityValue: { ...NO_VALUE, text: 'Paused until Monday' },
      value: true,
    });
  const listedAlerts: Listed['nodes'][number] = [
    'Switch',
    'Alerts',
    'alerts',
    [10, 20, 200, 40],
    'Paused until Monday',
  ];
  // A settings row beside its real switch, which has the same label and no testID.
  const LABEL = { accessibilityLabel: 'Alerts' };
  const row = () =>
    host('RCTView', {}, [
      host('RCTView', {
        ...LABEL,
        accessible: true,
        accessibilityValue: { ...NO_VALUE, text: 'Paused until Monday' },
      }),
      fiber(
        0,
        { displayName: 'Switch' },
        { ...LABEL, value: true, onValueChange: () => undefined },
        [host('RCTSwitch', { ...LABEL, value: true })],
      ),
    ]);
  const listedRow: Listed['nodes'] = [
    ['Other', 'Alerts', '', [10, 20, 200, 40], 'Paused until Monday'],
    ['Switch', 'Alerts', '', [150, 20, 50, 40], '1'],
  ];
  return assertVerdicts([
    beside('the value of a drawn switch', 'Paused until', 'mounted', alerts, listedAlerts),
    beside('a drawn switch with another value', 'Card declined', 'PASS', alerts, listedAlerts),
    beside('the value of a progress bar', '3 of 8 photos', 'mounted', bar, listedBar),
    beside('a progress bar with another value', 'Card declined', 'PASS', bar, listedBar),
    beside(
      'the value of a row that shares its label',
      'Paused until',
      'mounted',
      row,
      ...listedRow,
    ),
    beside(
      'a field that React holds as empty but the phone lists with other words',
      'Card declined',
      'PASS',
      reply,
      ['TextField', '', 'reply', [10, 20, 200, 40], 'Hello'],
    ),
    // iOS 27.2 lists an empty field's placeholder as its value.
    beside(
      'an empty field listed with its placeholder and nothing else',
      'Card declined',
      'PASS',
      () =>
        fiber(0, { displayName: 'TextInput' }, UNNAMED, [
          host('RCTSinglelineTextInputView', { ...UNNAMED, text: '' }),
        ]),
      ['TextField', '', '', [10, 20, 200, 40], 'Write a reply...'],
    ),
  ]);
});

// Intent: the rule above was asked for iOS alone; nobody has checked on a device what Android lists of such a view.
test('on Android a view with a testID and no height leaves the check unsure, as before', () => {
  const listed: Listed = {
    window: [0, 0, 1080, 2400],
    scale: 2.625,
    anchor: 'Lab top ready',
    nodes: [['android.widget.TextView', 'Lab top ready', '', [42, 363, 996, 65]]],
  };
  return assertVerdicts([
    [
      'a refresh control',
      'Report saved',
      () => [lab(list(refreshControl()))],
      'react',
      'android',
      listed,
    ],
    [
      'words inside it',
      'Terms',
      () => [lab(strip(host('RNCWebView')))],
      'react',
      'android',
      listed,
    ],
  ]);
});

// Intent: on an iPhone a "not on screen" check never passed on a screen pushed over React Navigation's bottom tab bar.
// The bar stays in sight, its names and badges are animated texts, and QaReN doubted each of them. A tab as React
// Navigation 7.22 builds it: an animated control spoken as one element, with the icon, the badge beside it and the name
// each some components deeper.
const nest = (levels: number, inner: Fiber): Fiber =>
  levels === 0 ? inner : wrap({}, nest(levels - 1, inner));
const navTab = (at: number, name: Fiber, badge?: Fiber) => {
  const spoken = { accessible: true, accessibilityLabel: `Tab ${at} of 4` };
  const icon = host('RCTView', {}, [
    host('RCTView', {}, [host('RNSVGSvgView', {}, [host('RNSVGPath')])]),
    ...(badge ? [nest(5, badge)] : []),
  ]);
  return touchableOpacity(spoken, nest(2, icon), nest(6, name));
};
const tabBar = (first = text('Home')) =>
  host('RCTView', {}, [
    navTab(1, first),
    navTab(2, text('Notifications'), text('2')),
    navTab(3, text('Tasks'), text('3')),
    navTab(4, text('Profile')),
  ]);
const underneath = () => hidden(list(refreshControl()));
const onTabs = (name: string, words: string, expected: string, ...bar: Fiber[]): Case => [
  name,
  words,
  () => [underneath(), pushed(), ...(bar.length ? bar : [tabBar()])],
  expected,
  'ios',
];

// Comparing each of these texts with all text of the control visits more views than one read may visit for text. Views
// are compared level by level, so the hidden text comes after them.
const rows = () =>
  touchableOpacity(
    {},
    ...Array.from({ length: 60 }, (_, at) => host('RCTView', {}, [text(`Row ${at}`)])),
  );

const deepHidden = () => {
  let view = text('Walnut deal', { style: { textTransform: 'uppercase' } });
  for (let level = 0; level < 5; level++) view = host('RCTView', {}, [view]);
  return hidden(view);
};

const capitalsBar = () => tabBar(text('Home', { style: { textTransform: 'uppercase' } }));

test('on iOS a check above a bottom tab bar settles for words that are nowhere', () =>
  assertVerdicts([
    onTabs('a notification over its list', 'Payment declined', 'PASS'),
    [
      'the list itself, nothing hidden',
      '2 new',
      () => [pushed(list(refreshControl())), tabBar()],
      'PASS',
      'ios',
    ],
    [
      'a screen pushed over another',
      'Sync failed',
      () => [iosHome(), pushed(), tabBar()],
      'PASS',
      'ios',
    ],
    ...PLATFORMS.map(
      (platform): Case => [
        'a control of many animated texts before a hidden view',
        'Report saved',
        () => [pushed(rows()), deepHidden()],
        'PASS',
        platform,
      ],
    ),
    // The app joins the texts it alone can read and cannot tell two tabs from two parts of one label.
    onTabs('the names of two tabs, one after the other', 'Tasks Profile', 'RCTText'),
    onTabs('a name in capitals, words nowhere', 'Report saved', 'PASS', capitalsBar()),
    onTabs(
      'a name in capitals beside a closed sheet',
      'Report saved',
      'PASS',
      capitalsBar(),
      host('TrueSheetView', {}),
    ),
    onTabs(
      'a name in capitals beside a hidden Modal',
      'Report saved',
      'PASS',
      capitalsBar(),
      hidden(modal()),
    ),
    onTabs(
      'a name in capitals in a Modal',
      'Report saved',
      'PASS',
      host('RCTModalHostView', {}, [capitalsBar()]),
    ),
    // The control's answer is not the text's own, so it lifts no doubt a window or a second element raises.
    onTabs(
      'a name in capitals behind an open sheet',
      'Report saved',
      'RCTText',
      capitalsBar(),
      trueSheet(),
    ),
    onTabs('a name in capitals behind a Modal', 'Report saved', 'RCTText', capitalsBar(), modal()),
    onTabs(
      'a name in capitals in two elements',
      'Report saved',
      'RCTText',
      accessible(capitalsBar()),
    ),
  ]));

test('on iOS a check above a bottom tab bar never passes for words a tab may hold', () => {
  const words = 'Quick notes';
  const split = () => host('RCTView', {}, [text('Quick'), text('notes')]);
  const inner = (word: string) => nest(8, control({}, animated(text(word))));
  const many = host(
    'RCTView',
    {},
    Array.from({ length: 256 }, () => host('RCTView')),
  );
  return assertVerdicts([
    onTabs("a tab's name", 'Tasks', 'mounted'),
    onTabs("a tab's name in other letters", 'TASKS', 'RCTText'),
    onTabs('a badge number', '3', 'mounted'),
    onTabs('a badge number and the name of its tab', '3 Tasks', 'RCTText'),
    onTabs('a name split over two texts of a tab', words, 'RCTText', tabBar(split())),
    onTabs(
      'a name split over two controls inside a tab',
      words,
      'RCTText',
      tabBar(host('RCTView', {}, [inner('Quick'), inner('notes')])),
    ),
    // The app compares the control's own text, and the label around it hides more than that.
    onTabs(
      'a name split over a labelled view and a control inside it',
      words,
      'RCTText',
      labelled(text('Quick'), control({}, animated(text('notes')))),
    ),
    onTabs('a web view in a tab', 'Terms', 'RNCWebView', tabBar(host('RNCWebView'))),
    onTabs(
      'a name that an animation sets',
      'Report saved',
      'RCTText',
      tabBar(wrap({ animatedProps: {} }, text('Home'))),
    ),
    onTabs(
      'a run outside any text',
      'Report saved',
      'RCTVirtualText',
      tabBar(host('RCTVirtualText', {}, [fiber(6, null, 'Home')])),
    ),
    onTabs(
      'a tab of more views than QaReN reads',
      'Report saved',
      'RCTText',
      tabBar(host('RCTView', {}, [text('Home'), many])),
    ),
  ]);
});

// Intent: the rule for tabs answers only for a text on a control. Elsewhere QaReN reads each text by itself, so words
// split over two texts it cannot read as plain must keep the doubt they had.
test('on iOS words split over two animated texts that are on no control stay unsure', () => {
  const beside = (name: string, ...texts: Fiber[]): Case => [
    name,
    'Copper total',
    () => [iosHome(), pushed(...texts)],
    'RCTText',
    'ios',
  ];
  const [one, two] = ['Copper', 'total'];
  const silent = { accessible: false };
  return assertVerdicts([
    beside('in a labelled group', labelled(animated(text(one)), animated(text(two)))),
    beside(
      'left out of what the phone speaks',
      animated(text(one, silent)),
      animated(text(two, silent)),
    ),
  ]);
});

// Intent: device QA saw "Pewter total" in plain sight pass as not on screen on an iOS simulator, because the app's text
// holds two direction marks nobody sees around the second word. Apps put such marks around names, prices and numbers in
// translated texts. Words in the plan and in the app count as a person reads them, on both platforms.
const UNSEEN: Array<[name: string, words: string, inApp: string]> = [
  ['two isolates', 'Pewter total', 'Pewter \u2068total\u2069'],
  ['an embedding', 'Pewter total', '\u202aPewter\u202c total'],
  ['a left-to-right mark', 'Pewter total', 'Pewter\u200e total'],
  ['a right-to-left mark', 'Pewter total', 'Pewter \u200ftotal'],
  ['an Arabic letter mark', 'Pewter total', 'Pewter \u061ctotal'],
  ['a zero-width space', 'Pewter total', 'Pew\u200bter total'],
  ['a zero-width non-joiner', 'Pewter total', 'Pew\u200cter total'],
  ['a zero-width joiner', 'Pewter total', 'Pew\u200dter total'],
  ['a word joiner', 'Pewter total', 'Pewter\u2060 total'],
  ['a byte order mark', 'Pewter total', 'Pewter \ufefftotal'],
  ['a soft hyphen', 'Pewter total', 'Pew\u00adter total'],
  ['an emoji style', 'Paid ❤ total', 'Paid ❤\ufe0f total'],
  ['a letter variant of a Japanese name', '葛城', '葛\u{e0100}城'],
];
const inSight = (platform: 'ios' | 'android', ...words: string[]): Listed => {
  const [view, label] =
    platform === 'ios'
      ? ['Other', 'StaticText']
      : ['android.view.ViewGroup', 'android.widget.TextView'];
  return {
    window: [0, 0, 402, 874],
    anchor: 'note-screen',
    nodes: [
      [view, '', 'note-screen', [10, 20, 200, 40]],
      ...words.map((shown, at): Listed['nodes'][number] => [
        label,
        shown,
        '',
        [10, 80 + 40 * at, 200, 20],
      ]),
    ],
  };
};

test('words in sight never pass as gone when the app or the plan holds characters nobody sees between them', () => {
  const [, words, marked] = UNSEEN[0];
  const row = (
    name: string,
    asked: string,
    platform: 'ios' | 'android',
    expected: string,
    ...views: Fiber[]
  ): Case => [name, asked, () => views, expected, platform];
  const listed = (
    name: string,
    asked: string,
    inApp: string,
    platform: 'ios' | 'android',
  ): Case => [
    `${name}, listed`,
    asked,
    () => [pushed(text(inApp))],
    'FAIL',
    platform,
    inSight(platform, inApp),
  ];
  // Only the app itself can compare this one.
  const animatedAway = (
    name: string,
    asked: string,
    inApp: string,
    platform: 'ios' | 'android',
  ): Case =>
    row(
      `${name}, in a hidden animated text`,
      asked,
      platform,
      'mounted',
      hidden(animated(text(inApp))),
      pushed(),
    );
  return assertVerdicts([
    ...PLATFORMS.flatMap((platform) => [
      ...[...UNSEEN, ['marks in the plan alone', marked, words] as const].flatMap(
        ([name, asked, inApp]) => [
          listed(name, asked, inApp, platform),
          animatedAway(name, asked, inApp, platform),
        ],
      ),
      row('marks in a labelled group', words, platform, 'mounted', pushed(labelled(text(marked)))),
      row(
        'marks in a hidden label',
        words,
        platform,
        'mounted',
        hidden(host('RCTImageView', { accessibilityLabel: marked })),
        pushed(),
      ),
      row(
        'marks and other letter case in a hidden text',
        'PEWTER TOTAL',
        platform,
        'RCTText',
        hidden(text(marked, { style: { textTransform: 'uppercase' } })),
        pushed(),
      ),
    ]),
    // Android lists the texts on a labelled control.
    row(
      'marks on a labelled control',
      words,
      'ios',
      'mounted',
      pushed(touchableOpacity(SPOKEN, text(marked))),
    ),
    row(
      'marks and other letter case on a labelled control',
      'PEWTER TOTAL',
      'ios',
      'RCTText',
      pushed(touchableOpacity(SPOKEN, text(marked))),
    ),
  ]);
});

test('on iOS characters nobody sees between the words hide them no more beside a view with a testID and no size', () => {
  const [, words, marked] = UNSEEN[0];
  const spoken = inSight('ios');
  spoken.nodes.push(['Other', 'Upload', '', [10, 80, 200, 20], marked]);
  return assertVerdicts([
    [
      'a listed text',
      words,
      () => [pushed(list(refreshControl()), text(marked))],
      'FAIL',
      'ios',
      inSight('ios', marked),
    ],
    besideControl('a text in a labelled group', words, 'mounted', labelled(text(marked))),
    besideControl('a text hidden from accessibility', words, 'mounted', hidden(text(marked))),
    besideControl('a placeholder', words, 'mounted', field({ value: '', placeholder: marked })),
    besideControl(
      'two texts, one with marks around it',
      words,
      'split',
      labelled(text('Pewter'), text('\u2068total\u2069')),
    ),
    [
      'a spoken value the phone lists',
      words,
      () => [
        pushed(
          list(refreshControl()),
          host('RCTView', {
            accessible: true,
            accessibilityLabel: 'Upload',
            accessibilityValue: { ...NO_VALUE, text: marked },
          }),
        ),
      ],
      'mounted',
      'ios',
      spoken,
    ],
  ]);
});

test('words that are nowhere still pass beside texts with characters nobody sees', () => {
  const shown = UNSEEN.map(([, , inApp]) => inApp);
  const texts = () => shown.map((words) => text(words));
  const behind = () => hidden(...texts(), ...texts().map((words) => animated(words)));
  const row = (
    name: string,
    words: string,
    platform: 'ios' | 'android',
    tree: Tree = () => [behind(), pushed(...texts())],
  ): Case => [name, words, tree, 'PASS', platform, inSight(platform, ...shown)];
  return assertVerdicts([
    ...PLATFORMS.flatMap((platform) => [
      row('other words', 'Parcel lost', platform),
      row('the words without the space a person sees', 'Pewtertotal', platform, () => [
        pushed(...texts()),
      ]),
      // With such characters left out nothing would remain, and every text holds nothing.
      row('only a character nobody sees, which no text holds', '\u2063', platform),
    ]),
    row('beside a view with a testID and no size', 'Parcel lost', 'ios', () => [
      behind(),
      pushed(list(refreshControl()), ...texts()),
    ]),
  ]);
});

// Intent: on an iOS simulator a check that words are nowhere stayed CHECK_UNSURE while a native sheet was open over a
// page with a view with a testID and no height, so the user could not get a verdict on an ordinary screen.
const SHEET_TITLE: Rect = [20, 600, 300, 26];
const sheetTitle = () => text('Sheet title', {}, SHEET_TITLE);
const trueSheet = (...inside: Fiber[]) =>
  host('TrueSheetView', {}, [
    host('TrueSheetContainerView', {}, [
      host('TrueSheetContentView', {}, [sheetTitle(), ...inside]),
    ]),
  ]);
const formSheet = (...inside: Fiber[]) =>
  host('RNSModalScreen', { stackPresentation: 'formSheet' }, [sheetTitle(), ...inside]);
// iOS lists the open sheet alone, and draws a part-height sheet smaller than React lays it out.
const listedSheet = (width = 1, height = width, label = 'Sheet title'): Listed => ({
  window: [0, 0, 402, 874],
  anchor: label,
  nodes: [['StaticText', label, '', [20, 600, 300 * width, 26 * height]]],
});
const hint = () =>
  host('RCTView', { testID: 'hint', accessibilityLiveRegion: 'polite' }, [], NO_HEIGHT);
// A form page as an app builds it: a field a Pressable wraps, the hint region, a labelled button with an icon and an
// option button. The keyboard library's scroll view hands Reanimated's animated props to both of its views, as read
// on iOS 27.2 with react-native-keyboard-controller 1.22.6, so React marks all that stands in it as animated.
const scrollInsets = () => ({ animatedProps: { viewDescriptors: {}, initial: {} } });
const scrolled = (insets: () => Props, ...more: Fiber[]) =>
  host('ClippingScrollViewDecoratorView', insets(), [
    wrap(
      insets(),
      host('RCTScrollView', {}, [
        host('RCTScrollContentView', {}, [
          text('Which number'),
          pressableAt(
            [20, 200, 360, 42],
            { accessible: true, testID: 'number-pressable' },
            field({ testID: 'number', accessible: true, value: '', placeholder: '' }),
          ),
          hint(),
          pressableAt(
            [20, 265, 360, 60],
            { accessible: true, accessibilityLabel: 'Where it is' },
            icon(),
          ),
          pressable({ accessible: true, onClick: () => undefined }, text('Form sheet')),
          ...more,
        ]),
      ]),
    ),
  ]);
const formPage = (...more: Fiber[]) => scrolled(scrollInsets, ...more);
// The same page in React Native's own scroll view, where no animation reaches a text.
const stillPage = (...more: Fiber[]) => scrolled(() => ({}), ...more);
const header = () => host('RNSScreenStackHeaderConfig', { title: '' });
const sheetPage = (...more: Fiber[]) => pushed(formPage(...more), header());
const stillSheetPage = (...more: Fiber[]) => pushed(stillPage(...more), header());
const movedLabel = (words: string, holder: typeof pressable = control) =>
  holder(
    { accessible: true },
    text(words, { style: { transform: [{ translateY: -8 }] } }, [28, 210, 120, 20]),
    emptyField(''),
  );
const overSheet = (
  name: string,
  words: string,
  expected: string,
  tree: Tree,
  listed = listedSheet(),
): Case => [name, words, tree, expected, 'ios', listed];

test('on iOS words that are nowhere pass beside a view with a testID and no height while a native sheet covers part of the screen', () =>
  assertVerdicts([
    overSheet('a true-sheet', 'Copper refund', 'PASS', () => [sheetPage(), trueSheet()]),
    overSheet(
      'a true-sheet that iOS draws smaller',
      'Copper refund',
      'PASS',
      () => [sheetPage(), trueSheet()],
      listedSheet(0.9602),
    ),
    overSheet(
      'a form sheet that iOS draws smaller, over a page hidden from accessibility',
      'Copper refund',
      'PASS',
      () => [hidden(sheetPage()), formSheet()],
      listedSheet(0.9602),
    ),
    overSheet(
      'a closed sheet on the page',
      'Copper refund',
      'PASS',
      () => [sheetPage(host('TrueSheetView', {}))],
      {
        window: [0, 0, 402, 874],
        anchor: 'Which number',
        nodes: [
          ['StaticText', 'Which number', '', [10, 20, 200, 40]],
          ['Other', '', 'number-pressable', [20, 200, 360, 42]],
        ],
      },
    ),
  ]));

const HARBOR = 'Harbor invoice';
const flatV = () => strip();
const behindSheet = (name: string, words: string, expected: string, ...behind: Fiber[]): Case =>
  overSheet(name, words, expected, () => [sheetPage(...behind), trueSheet()]);
const labelledCard = (accessibilityLabel: string, ...inside: Fiber[]) =>
  pressable({ accessible: true, accessibilityLabel }, ...inside);
const emptyField = (placeholder: string) =>
  field({ testID: 'search', accessible: true, value: '', placeholder });
const headerButton = (accessibilityLabel: string) =>
  host('RNSScreenStackHeaderConfig', { title: '' }, [
    host('RNSScreenStackHeaderSubview', {}, [labelledCard(accessibilityLabel, icon())]),
  ]);
const spokenValue = (words: string) =>
  host('RCTView', { accessible: true, accessibilityValue: { ...NO_VALUE, text: words } });

// Intent: the sheet rule above must bring no wrong pass: words left on the page behind an open sheet stay unproven.
test('on iOS words behind an open native sheet never pass as gone beside a view with a testID and no height', () =>
  assertVerdicts([
    behindSheet('as a label', HARBOR, 'mounted', labelledCard(HARBOR, icon())),
    behindSheet('as a placeholder', HARBOR, 'mounted', emptyField(HARBOR)),
    behindSheet("as a header button's label", HARBOR, 'mounted', headerButton(HARBOR)),
    behindSheet('as a spoken value', 'forty', 'mounted', spokenValue('forty')),
    behindSheet(
      'as capitals',
      'HARBOR INVOICE',
      'RCTText',
      text(HARBOR, { style: { textTransform: 'uppercase' } }),
    ),
    behindSheet(
      'as a text that animatedProps may draw over',
      HARBOR,
      'RCTText',
      wrap({ animatedProps: {} }, text('0')),
    ),
    behindSheet('as a spoken number on a view that is not accessible', '40', 'RCTView', progress()),
    // A fixed offset moves the label without animating its words, so only the scroll view counts as animated.
    overSheet('a field label that a transform moves', 'Copper refund', 'PASS', () => [
      sheetPage(movedLabel('Account name')),
      trueSheet(),
    ]),
    overSheet('that label in a view without a press handler', 'Copper refund', 'PASS', () => [
      sheetPage(movedLabel('Account name', pressable)),
      trueSheet(),
    ]),
    overSheet('that label holding the words', HARBOR, 'mounted', () => [
      sheetPage(movedLabel(HARBOR)),
      trueSheet(),
    ]),
    overSheet('that label holding part of the words', HARBOR, 'RCTText', () => [
      sheetPage(movedLabel('Harbor'), text('invoice')),
      trueSheet(),
    ]),
    // Device QA saw this pass on iOS 27.2: the page under a form sheet is hidden from accessibility.
    overSheet(
      'split over two texts of a hidden page under a form sheet',
      'invoice Ledger',
      'RCTText',
      () => [hidden(sheetPage(text(HARBOR), text('Ledger'))), formSheet()],
      listedSheet(0.9602),
    ),
    overSheet(
      'the first of those two texts alone',
      'invoice Ledger',
      'PASS',
      () => [hidden(sheetPage(text(HARBOR))), formSheet()],
      listedSheet(0.9602),
    ),
    behindSheet(
      'as two halves on two touchables',
      HARBOR,
      'RCTText',
      touchableOpacity({}, text('Harbor')),
      touchableOpacity({}, text('invoice')),
    ),
  ]));

// Intent: the unsure message names the view without a size, so the app's developer knows what to change.
test('on iOS an unsure check beside a view with a testID and no height names that view', async () => {
  const listed = listedSheet();
  const reason = (tree: Tree, platform: 'ios' | 'android' = 'ios', privacy?: ObservedPrivacy) =>
    settled(reasonOf(HARBOR, tree, platform, listed, privacy));
  const behind = () => [sheetPage(labelledCard(HARBOR, icon())), trueSheet()];
  const named = 'the screen also holds a view with a testID and no width or height ("hint")';
  assert.ok((await reason(behind)).includes(named));
  const two = () => [sheetPage(labelledCard(HARBOR, icon()), strip()), trueSheet()];
  assert.ok(
    (await reason(two)).includes(
      'the screen also holds 2 views with a testID and no width or height ("hint" and others)',
    ),
  );
  const withheld = new ObservedPrivacy();
  withheld.inheritHistory();
  const masked = await reason(behind, 'ios', withheld);
  assert.ok(masked.includes('no width or height (•••)'), masked);
  assert.ok(!masked.includes('"hint"'), masked);
  assert.ok(!(await reason(behind, 'android')).includes('no width or height'));
  // The app withholds its answer for all four texts in the scroll view, which is not an incomplete read.
  const split = () => [hidden(sheetPage(text(HARBOR), text('Ledger'))), formSheet()];
  const joined = (privacy?: ObservedPrivacy) =>
    settled(reasonOf('invoice Ledger', split, 'ios', listed, privacy));
  const unread = await joined();
  assert.ok(unread.includes('cannot read all words of 4 views'), unread);
  assert.ok(unread.includes(named), unread);
  const hiddenHint = await joined(withheld);
  assert.ok(hiddenHint.includes('no width or height (•••)'), hiddenHint);
});

// Intent: an animation that only moves a text, such as a keyboard-aware scroll view's, cannot change its words, so the
// app may answer for it. An animation of the text itself may set them, and QaReN gets no content of these texts, so
// the app has to see words split over them.
test('on iOS an animated page settles no text that animates itself or shows the words with another text', () => {
  const nowhere = (name: string, ...behind: Fiber[]) =>
    behindSheet(name, 'Copper refund', 'RCTText', ...behind);
  const own = scrollInsets;
  return assertVerdicts([
    nowhere('a text that its own animation sets', wrap(own(), text('0'))),
    nowhere(
      'a text that an animated wrapper up to its view sets',
      wrap(own(), wrap({}, text('0'))),
    ),
    nowhere(
      'a text with a part that animates itself',
      host('RCTText', {}, [wrap(own(), host('RCTVirtualText', {}, [fiber(6, null, '0')]))]),
    ),
    nowhere(
      'a text with a part that plain animatedProps may draw over',
      host('RCTText', {}, [
        wrap({ animatedProps: {} }, host('RCTVirtualText', {}, [fiber(6, null, '0')])),
      ]),
    ),
    // Each is short enough alone; together they pass the characters one read may hold for styled text.
    overSheet(
      'a fifth long text on a page no animation reaches',
      'Copper refund',
      'RCTText',
      () => [
        stillSheetPage(...Array.from({ length: 5 }, () => text('x'.repeat(4000)))),
        trueSheet(),
      ],
    ),
    behindSheet('split over two texts', HARBOR, 'RCTText', text('Harbor'), text('invoice')),
  ]);
});

// Intent: a screen or platform outside the sheet repair must keep the answer it had.
test('screens outside the native sheet repair keep their answers', () => {
  const lower = () => hidden(pushed(host('TrueSheetView', {})));
  // Each read builds its own view: a view put into another row's tree while the app reads this one makes the app
  // refuse the read as changed.
  const sized = (name: string, words: string, expected: string, behind: () => Fiber): Case[] =>
    PLATFORMS.map((platform) => [
      `${name}, every view with a size`,
      words,
      () => [lower(), pushed(behind(), trueSheet())],
      // Android has never read the sheet's kind.
      platform === 'ios' ? expected : 'TrueSheetView',
      platform,
      platform === 'ios' ? listedSheet() : undefined,
    ]);
  const sheetOnPage = (
    name: string,
    words: string,
    expected: string,
    listed: Listed,
    ...behind: Fiber[]
  ): Case => overSheet(name, words, expected, () => [sheetPage(...behind), trueSheet()], listed);
  const uncovered = (name: string, expected: string, ...behind: Fiber[]): Case =>
    overSheet(
      name,
      'Copper refund',
      expected,
      () => [sheetPage(...behind), formSheet()],
      listedSheet(0.9602),
    );
  const front = (name: string, words: string, ...views: Fiber[]): Case => [
    name,
    words,
    () => [pushed(list(refreshControl()), ...views)],
    'PASS',
    'ios',
  ];
  return assertVerdicts([
    ...sized('an icon label behind the sheet', HARBOR, 'TrueSheetView', () =>
      labelledCard(HARBOR, icon()),
    ),
    ...sized('capitals behind the sheet', 'HARBOR INVOICE', 'TrueSheetView', () =>
      text(HARBOR, { style: { textTransform: 'uppercase' } }),
    ),
    ...sized('a header title behind the sheet', HARBOR, 'TrueSheetView', () =>
      host('RNSScreenStackHeaderConfig', { title: HARBOR }),
    ),
    // A share sheet's row of another size is not the page's text.
    sheetOnPage(
      'a page text repeated 11 percent smaller',
      'Copper refund',
      'page',
      listedSheet(0.89),
    ),
    sheetOnPage(
      'a sheet text drawn by two factors',
      'Copper refund',
      'page',
      listedSheet(0.96, 0.7),
    ),
    // Only a sheet is drawn smaller: a page with no open sheet must be listed at its own size.
    ...(
      [
        [1, 'PASS'],
        [0.96, 'page'],
      ] as const
    ).map(([scale, expected]) =>
      overSheet(
        `a page listed at ${scale} of its size with no open sheet`,
        'Copper refund',
        expected,
        () => [stillSheetPage(sheetTitle())],
        listedSheet(scale),
      ),
    ),
    uncovered('a form sheet over a page that is not hidden', 'RNSModalScreen'),
    sheetOnPage(
      'SVG text behind the sheet',
      HARBOR,
      'RNSVGText, RNSVGTSpan',
      listedSheet(),
      host('RNSVGSvgView', {}, [host('RNSVGText', {}, [host('RNSVGTSpan', { content: HARBOR })])]),
    ),
    sheetOnPage(
      'a web page behind the sheet',
      HARBOR,
      'RNCWebView',
      listedSheet(),
      host('RNCWebView'),
    ),
    front('digits beside a progress bar', '€5', progress()),
    front('digits beside an accessible progress bar', '€5', progress({ accessible: true })),
    front(
      'a view labelled by another',
      'Copper refund',
      pressable({ accessible: true, 'aria-labelledby': 'x' }),
    ),
    front(
      'a labelled view in an animated wrapper',
      'Copper refund',
      wrap({ animatedProps: {} }, labelledCard('Go on')),
    ),
  ]);
});

// Intent: the README's known limits. Each row is what QaReN does today, so that a change to one is seen.
test('the known limits of the native sheet repair', () => {
  const words = (name: string, asked: string, ...behind: Fiber[]) =>
    overSheet(name, asked, 'PASS', () => [stillSheetPage(...behind), trueSheet()]);
  const image = host('RCTImageView', { source: [{ uri: 'harbor.png' }] });
  const header = (title: string) => host('RNSScreenStackHeaderConfig', { title });
  const behindModal = (name: string, asked: string, expected: string, ...page: Fiber[]) =>
    overSheet(name, asked, expected, () => [stillSheetPage(...page), modal()], {
      window: [0, 0, 402, 874],
      anchor: 'Small card',
      nodes: [['StaticText', 'Small card', '', [10, 20, 200, 40]]],
    });
  const link = () =>
    text('terms', { style: { textTransform: 'uppercase' }, onClick: () => undefined });
  const behindOverlay = (name: string, asked: string, expected: string, ...page: Fiber[]): Case => [
    name,
    asked,
    () => [pushed(flatV(), ...page), host('RNSFullWindowOverlay')],
    expected,
    'ios',
  ];
  return assertVerdicts([
    // Wrong passes.
    words("iOS's own Back", 'Back', header('Total')),
    words('a sixth tab, for which iOS draws More', 'More', tabs(...five(), tab({ title: 'Help' }))),
    words('a word inside a picture', 'Harbor', image),
    words('split over a text and a placeholder', HARBOR, text('Harbor'), emptyField('invoice')),
    words('split over a text and a header title', HARBOR, text('invoice'), header('Harbor')),
    words('split over two tabs', 'Home Plans', tabs(...five())),
    words('stored with a decomposed accent', 'Café', text('Cafe\u0301')),
    words('a label with a no-break space', '10 EUR', labelledCard('10\u00a0EUR', icon())),
    words('split over a text and a label', HARBOR, text('Harbor'), labelledCard('invoice', icon())),
    words(
      'split over two labels',
      HARBOR,
      labelledCard('Harbor', icon()),
      labelledCard('invoice', icon()),
    ),
    words('split over a text and a spoken value', HARBOR, text('Harbor'), spokenValue('invoice')),
    words(
      'split over a text and a refresh control title',
      HARBOR,
      text('Harbor'),
      host('RCTRefreshControl', { title: 'invoice' }),
    ),
    words('a placeholder with a no-break space', '10 EUR', emptyField('10\u00a0EUR')),
    words('a header title with a no-break space', '10 EUR', header('10\u00a0EUR')),
    words(
      'split over a text and a hidden text that animates itself',
      HARBOR,
      text('Harbor'),
      hidden(animated(text('invoice'))),
    ),
    overSheet(
      'a spoken number on a view that is not accessible, a form sheet over a hidden page',
      '40',
      'PASS',
      () => [hidden(sheetPage()), formSheet(progress())],
    ),
    behindModal(
      'behind a Modal, split over a text and a label',
      HARBOR,
      'PASS',
      text('Harbor'),
      labelledCard('invoice', icon()),
    ),
    behindModal(
      'behind a Modal, split over two labels',
      HARBOR,
      'PASS',
      labelledCard('Harbor', icon()),
      labelledCard('invoice', icon()),
    ),
    behindModal(
      'behind a Modal, split over a text and a spoken value',
      HARBOR,
      'PASS',
      text('Harbor'),
      spokenValue('invoice'),
    ),
    behindModal(
      'behind a Modal, split over a text and a placeholder',
      HARBOR,
      'PASS',
      text('Harbor'),
      emptyField('invoice'),
    ),
    behindModal(
      'behind a Modal, a label with a no-break space',
      '10 EUR',
      'PASS',
      labelledCard('10\u00a0EUR', icon()),
    ),
    // The touchable's animation only moves its text, so the app answers for it.
    behindModal(
      'behind a Modal, a touchable that is not accessible, words nowhere',
      'Copper refund',
      'PASS',
      touchableOpacity({ accessible: false }, text('Save')),
    ),
    [
      'a field in a pressable over hidden screens, no view without a size',
      'Copper refund',
      () => [iosHome(), pushed(pressable({ accessible: true }, emptyField('')))],
      'PASS',
      'ios',
    ],
    // Right passes not given.
    behindModal(
      'behind a Modal, a link in capitals, words nowhere',
      'Copper refund',
      'RCTText',
      link(),
    ),
    behindModal('behind a Modal, a progress bar, digits nowhere', '€5', 'RCTView', progress()),
    behindModal(
      'behind a Modal, a gesture button with animated text, words nowhere',
      'Copper refund',
      'RCTText',
      host('RNGestureHandlerButton', { onClick: () => undefined }, [animated(text('Copper'))]),
    ),
    behindOverlay(
      'behind an empty full-window overlay, a progress bar',
      '€5',
      'RCTView',
      progress(),
    ),
    // A share sheet's row that repeats a text of the sheet, a little smaller, still stands for that text.
    overSheet(
      'a share sheet row 4 percent smaller than a text of the open sheet, capitals behind',
      'HARBOR INVOICE',
      'RCTText',
      () => [sheetPage(text(HARBOR, { style: { textTransform: 'uppercase' } })), trueSheet()],
      listedSheet(0.96),
    ),
    behindSheet(
      'words nowhere, a text behind the sheet that QaReN cannot read as plain',
      'Copper refund',
      'RCTText',
      text(HARBOR, { adjustsFontSizeToFit: true }),
    ),
  ]);
});

const pressWrap = (props: Props = {}, ...children: Fiber[]) =>
  pressable({ accessible: true, accessibilityRole: 'button', onClick() {}, ...props }, ...children);
const wrappedField = (props: Props = {}, type = 'RCTSinglelineTextInputView') =>
  host(type, { testID: 'f', accessible: true, text: '', value: '', ...props });
const smallSheet = () =>
  host('TrueSheetView', {}, [
    host('TrueSheetContainerView', {}, [
      host('TrueSheetContentView', {}, [
        text('Small card'),
        pressable({ accessible: true, accessibilityLabel: 'Pick' }),
      ]),
    ]),
  ]);

const sheetAnchorListed: Listed = {
  window: [0, 0, 402, 874],
  anchor: 'When to ping',
  nodes: [
    ['Other', '', 'sheet-root', [8, 580, 386, 286]],
    ['StaticText', 'When to ping', '', [28, 612, 273, 24]],
  ],
};

const alertInFrontListed: Listed = {
  window: [0, 0, 402, 874],
  anchor: 'note-screen',
  nodes: [
    ['Other', '', 'note-screen', [10, 20, 200, 40]],
    ['StaticText', 'New note', '', [10, 20, 200, 40]],
    ['Element(7)', 'Confirm', '', [40, 300, 320, 180]],
    ['StaticText', 'Confirm', '', [60, 320, 200, 24]],
  ],
};

const inheritedAriaLabelProps = Object.assign(Object.create({ 'aria-label': 'Harbor invoice' }), {
  testID: 'f',
  accessible: true,
  text: '',
  value: '',
});

// Intent: the user's priority on bugs found testing their app: a check for absent words settles beside an empty field inside a pressable.
test('on iOS an empty field in a pressable lets words that are nowhere pass', () =>
  assertVerdicts([
    [
      'R1 empty field in Pressable, hidden home, no sheet, nowhere',
      'Copper refund',
      () => [iosHome(), pushed(pressWrap({}, wrappedField()))],
      'PASS',
      'ios',
    ],
    [
      'R2 empty multiline field in Pressable, hidden home, nowhere',
      'Copper refund',
      () => [iosHome(), pushed(pressWrap({}, wrappedField({}, 'RCTMultilineTextInputView')))],
      'PASS',
      'ios',
    ],
    [
      'R3 empty field in accessible View (no onPress), hidden home, nowhere',
      'Copper refund',
      () => [iosHome(), pushed(accessible(text('Plain group'), wrappedField()))],
      'PASS',
      'ios',
    ],
    [
      'R4 two empty fields in accessible View, hidden home, nowhere',
      'Copper refund',
      () => [
        iosHome(),
        pushed(accessible(wrappedField({ testID: 'a' }), wrappedField({ testID: 'b' }))),
      ],
      'PASS',
      'ios',
    ],
    [
      'R5 empty field with own label in Pressable, hidden home, nowhere',
      'Copper refund',
      () => [
        iosHome(),
        pushed(pressWrap({}, wrappedField({ accessibilityLabel: 'Policy number' }))),
      ],
      'PASS',
      'ios',
    ],
    [
      'R6 empty field in labelled Pressable, hidden home, no sheet, nowhere',
      'Copper refund',
      () => [iosHome(), pushed(pressWrap({ accessibilityLabel: 'Policy number' }, wrappedField()))],
      'PASS',
      'ios',
    ],
    [
      'R7 empty field in Pressable beside zero-size text (nothing hidden), nowhere',
      'Copper refund',
      () => [pushed(pressWrap({}, wrappedField()), text('Sent', {}, ZERO))],
      'PASS',
      'ios',
    ],
    [
      'R8 empty field in Pressable behind open TrueSheet, sized hint, nowhere',
      'Copper refund',
      () => [
        iosHome(),
        pushed(
          pressWrap({}, wrappedField()),
          host('RCTView', { testID: 'hint' }, [text('8 digits')], [0, 0, 300, 18]),
          smallSheet(),
        ),
      ],
      'PASS',
      'ios',
    ],
    [
      'R9 empty field in Pressable behind open Modal, hidden home, nowhere',
      'Copper refund',
      () => [iosHome(), pushed(pressWrap({}, wrappedField()), modal())],
      'PASS',
      'ios',
    ],
  ]));

// Intent: settling an empty field must bring no new wrong pass.
test('a field in a pressable that may hold or show the words never passes them as gone', () =>
  assertVerdicts([
    [
      'S1 placeholder holds words in Pressable',
      'Harbor invoice',
      () => [iosHome(), pushed(pressWrap({}, wrappedField({ placeholder: 'Harbor invoice' })))],
      'mounted',
      'ios',
    ],
    [
      'S2 own accessibilityLabel holds words in Pressable',
      'Harbor invoice',
      () => [
        iosHome(),
        pushed(pressWrap({}, wrappedField({ accessibilityLabel: 'Harbor invoice' }))),
      ],
      'mounted',
      'ios',
    ],
    [
      'S3 own aria-label holds words in Pressable',
      'Harbor invoice',
      () => [iosHome(), pushed(pressWrap({}, wrappedField({ 'aria-label': 'Harbor invoice' })))],
      'mounted',
      'ios',
    ],
    [
      'S4 own spoken value holds words in Pressable',
      'Harbor invoice',
      () => [
        iosHome(),
        pushed(
          pressWrap(
            {},
            wrappedField({ accessibilityValue: { ...NO_VALUE, text: 'Harbor invoice' } }),
          ),
        ),
      ],
      'mounted',
      'ios',
    ],
    [
      'S5 placeholder holds words with direction mark',
      'Harbor invoice',
      () => [
        iosHome(),
        pushed(pressWrap({}, wrappedField({ placeholder: 'Har\u200ebor invoice' }))),
      ],
      'mounted',
      'ios',
    ],
    [
      'S6 typed text equals words in Pressable',
      'Harbor invoice',
      () => [
        iosHome(),
        pushed(pressWrap({}, wrappedField({ text: 'Harbor invoice', value: 'Harbor invoice' }))),
      ],
      'RCTSinglelineTextInputView',
      'ios',
    ],
    [
      'S7 typed text is other words in Pressable, checking nowhere',
      'Copper refund',
      () => [iosHome(), pushed(pressWrap({}, wrappedField({ text: '12345', value: '12345' })))],
      'RCTSinglelineTextInputView',
      'ios',
    ],
    [
      'S8 uncontrolled field in Pressable, checking nowhere',
      'Copper refund',
      () => [
        iosHome(),
        pushed(pressWrap({}, host('RCTSinglelineTextInputView', { testID: 'f', text: '' }))),
      ],
      'RCTSinglelineTextInputView',
      'ios',
    ],
    [
      'S9 animatedProps on field wrapper in Pressable, checking nowhere',
      'Copper refund',
      () => [iosHome(), pushed(pressWrap({}, wrap({ animatedProps: {} }, wrappedField())))],
      'RCTSinglelineTextInputView',
      'ios',
    ],
    [
      'S10 accessibilityLabelledBy on field in Pressable, checking nowhere',
      'Copper refund',
      () => [iosHome(), pushed(pressWrap({}, wrappedField({ accessibilityLabelledBy: 'lbl' })))],
      'RCTSinglelineTextInputView',
      'ios',
    ],
    [
      'S11 empty field inside labelled non-pressable View, checking label',
      'Harbor invoice',
      () => [iosHome(), pushed(labelled(wrappedField()))],
      'RCTSinglelineTextInputView',
      'ios',
    ],
    [
      'S12 empty field inside labelled Pressable behind Modal, checking label',
      'Harbor invoice',
      () => [
        iosHome(),
        pushed(pressWrap({ accessibilityLabel: 'Harbor invoice' }, wrappedField()), modal()),
      ],
      'RCTSinglelineTextInputView',
      'ios',
    ],
    [
      'S13 empty field inside labelled Pressable behind TrueSheet, checking label',
      'Harbor invoice',
      () => [
        iosHome(),
        pushed(pressWrap({ accessibilityLabel: 'Harbor invoice' }, wrappedField()), smallSheet()),
      ],
      'RCTSinglelineTextInputView',
      'ios',
    ],
    [
      'S14 unknown native view CustomTextInputView in Pressable, nowhere',
      'Copper refund',
      () => [
        iosHome(),
        pushed(pressWrap({}, host('CustomTextInputView', { text: '', value: '' }))),
      ],
      'CustomTextInputView',
      'ios',
    ],
    [
      'S15a empty-prop field with nested RCTVirtualText child in Pressable',
      'Harbor invoice',
      () => [
        iosHome(),
        pushed(
          pressWrap(
            {},
            host(
              'RCTSinglelineTextInputView',
              { testID: 'f', accessible: true, text: '', value: '' },
              [host('RCTVirtualText', {}, [fiber(6, null, 'Harbor invoice')])],
            ),
          ),
        ),
      ],
      'RCTSinglelineTextInputView',
      'ios',
    ],
    [
      'S15b empty-prop field with raw HostText child in Pressable',
      'Harbor invoice',
      () => [
        iosHome(),
        pushed(
          pressWrap(
            {},
            host(
              'RCTSinglelineTextInputView',
              { testID: 'f', accessible: true, text: '', value: '' },
              [fiber(6, null, 'Harbor invoice')],
            ),
          ),
        ),
      ],
      'RCTSinglelineTextInputView',
      'ios',
    ],
    [
      'S16a labelled Pressable field behind accessibilityViewIsModal view',
      'Harbor invoice',
      () => [
        iosHome(),
        pushed(
          pressWrap({ accessibilityLabel: 'Harbor invoice' }, wrappedField()),
          host('RCTView', { accessibilityViewIsModal: true }, [
            text('When to ping', {}, [28, 612, 273, 24]),
          ]),
        ),
      ],
      'RCTSinglelineTextInputView',
      'ios',
      sheetAnchorListed,
    ],
    [
      'S16b labelled Pressable field behind aria-modal view',
      'Harbor invoice',
      () => [
        iosHome(),
        pushed(
          pressWrap({ accessibilityLabel: 'Harbor invoice' }, wrappedField()),
          host('RCTView', { 'aria-modal': true }, [text('When to ping', {}, [28, 612, 273, 24])]),
        ),
      ],
      'RCTSinglelineTextInputView',
      'ios',
      sheetAnchorListed,
    ],
    [
      'S16c labelled Pressable field behind RNSModalScreen formSheet',
      'Harbor invoice',
      () => [
        iosHome(),
        pushed(
          pressWrap({ accessibilityLabel: 'Harbor invoice' }, wrappedField()),
          host('RNSModalScreen', { stackPresentation: 'formSheet' }, [
            text('When to ping', {}, [28, 612, 273, 24]),
          ]),
        ),
      ],
      'RCTSinglelineTextInputView',
      'ios',
      sheetAnchorListed,
    ],
    [
      'S16d labelled Pressable field behind native share sheet',
      'Harbor invoice',
      () => [
        iosHome(),
        pushed(pressWrap({ accessibilityLabel: 'Harbor invoice' }, wrappedField())),
      ],
      'RCTSinglelineTextInputView',
      'ios',
      sheetAnchorListed,
    ],
    [
      'S16e labelled Pressable field behind app Alert',
      'Harbor invoice',
      () => [
        iosHome(),
        pushed(pressWrap({ accessibilityLabel: 'Harbor invoice' }, wrappedField())),
      ],
      'RCTSinglelineTextInputView',
      'ios',
      alertInFrontListed,
    ],
    [
      'S16f nested Pressables: outer labelled Card, inner labelled Harbor invoice',
      'Harbor invoice',
      () => [
        iosHome(),
        pushed(
          pressWrap(
            { accessibilityLabel: 'Card' },
            pressWrap({ accessibilityLabel: 'Harbor invoice' }, wrappedField()),
          ),
        ),
      ],
      'RCTSinglelineTextInputView',
      'ios',
    ],
    [
      'S16g outer unlabelled Pressable, inner labelled View wrapping empty field',
      'Harbor invoice',
      () => [
        iosHome(),
        pushed(
          pressWrap(
            {},
            host('RCTView', { accessibilityLabel: 'Harbor invoice' }, [wrappedField()]),
          ),
        ),
      ],
      'RCTSinglelineTextInputView',
      'ios',
    ],
    [
      'S16h zero-height un-testID labelled Pressable wrapping sized empty field',
      'Harbor invoice',
      () => [
        iosHome(),
        pushed(
          host(
            'RCTView',
            { accessible: true, accessibilityLabel: 'Harbor invoice', onClick() {} },
            [wrappedField()],
            ZERO,
          ),
        ),
      ],
      'RCTSinglelineTextInputView',
      'ios',
    ],
    [
      'S17a numeric aria-label on field in Pressable beside zero-size text',
      '4210',
      () => [pushed(text('Sent', {}, ZERO), pressWrap({}, wrappedField({ 'aria-label': 4210 })))],
      'RCTSinglelineTextInputView',
      'ios',
    ],
    [
      'S17b prototype-inherited aria-label on field in Pressable',
      'Harbor invoice',
      () => [
        iosHome(),
        pushed(pressWrap({}, host('RCTSinglelineTextInputView', inheritedAriaLabelProps))),
      ],
      'RCTSinglelineTextInputView',
      'ios',
    ],
    [
      'S17c numeric aria-label on outer Pressable wrapping empty field',
      '4210',
      () => [pushed(text('Sent', {}, ZERO), pressWrap({ 'aria-label': 4210 }, wrappedField()))],
      'RCTSinglelineTextInputView',
      'ios',
    ],
    [
      'S18a root screen (no hidden view): wrapped field placeholder holds words',
      'Harbor invoice',
      () => [pushed(pressWrap({}, wrappedField({ placeholder: 'Harbor invoice' })))],
      'mounted',
      'ios',
    ],
    [
      'S18b root screen (no hidden view): wrapped field typed value holds words',
      'Harbor invoice',
      () => [
        pushed(pressWrap({}, wrappedField({ text: 'Harbor invoice', value: 'Harbor invoice' }))),
      ],
      'RCTSinglelineTextInputView',
      'ios',
    ],
  ]));

// Intent: Android, unwrapped fields and an empty field on a first screen answer as before.
test('screens outside the pressable field repair keep their answers', () =>
  assertVerdicts([
    [
      'G1 unwrapped field with other placeholder, hidden home, nowhere',
      'Copper refund',
      () => [iosHome(), pushed(wrappedField({ placeholder: 'Type here' }))],
      'PASS',
      'ios',
    ],
    [
      'G2 Android empty field in Pressable, hidden home, nowhere',
      'Copper refund',
      () => [
        androidHome(),
        pushed(pressWrap({}, host('AndroidTextInput', { text: '', value: '' }))),
      ],
      'PASS',
      'android',
    ],
    [
      'G3 Android field in Pressable behind alert, checking nowhere',
      'Copper refund',
      () => [androidHome(), lab(pressWrap({}, host('AndroidTextInput', { text: '', value: '' })))],
      'AndroidTextInput',
      'android',
      alert,
    ],
    [
      'G4 root screen (no hidden view): empty wrapped field, words nowhere',
      'Copper refund',
      () => [pushed(pressWrap({}, wrappedField({ placeholder: 'Enter ref' })))],
      'PASS',
      'ios',
    ],
    [
      'G5 unwrapped field behind a Modal on a first screen, words nowhere',
      'Copper refund',
      () => [pushed(field({ value: '', accessible: true }), modal())],
      'PASS',
      'ios',
    ],
  ]));

// Intent: each wrong pass the app's owner accepted with the repair stays written down.
test('the known limits of the pressable field repair', () =>
  assertVerdicts([
    [
      'L1 decomposed accent in placeholder of field in Pressable',
      'Café',
      () => [iosHome(), pushed(pressWrap({}, wrappedField({ placeholder: 'Cafe\u0301' })))],
      'PASS',
      'ios',
    ],
    [
      'L2 no-break space in placeholder of field in Pressable',
      '10 EUR',
      () => [iosHome(), pushed(pressWrap({}, wrappedField({ placeholder: '10\u00a0EUR' })))],
      'PASS',
      'ios',
    ],
    [
      'L3 split over sibling Text and placeholder in Pressable',
      'Card number',
      () => [
        iosHome(),
        pushed(pressWrap({}, text('Card'), wrappedField({ placeholder: 'number' }))),
      ],
      'PASS',
      'ios',
    ],
    [
      'A3a TouchableOpacity button text above TrueSheet beside empty wrapped field',
      'Harbor invoice',
      () => [
        iosHome(),
        pushed(
          pressWrap({}, wrappedField()),
          touchableOpacity({}, text('Harbor invoice')),
          smallSheet(),
        ),
      ],
      'PASS',
      'ios',
      sheetAnchorListed,
    ],
    [
      'A3f second unwrapped typed field above TrueSheet beside empty wrapped field',
      'Harbor invoice',
      () => [
        iosHome(),
        pushed(
          pressWrap({}, wrappedField({ testID: 'f1' })),
          wrappedField({ testID: 'f2', text: 'Harbor invoice', value: 'Harbor invoice' }),
          smallSheet(),
        ),
      ],
      'PASS',
      'ios',
      sheetAnchorListed,
    ],
    [
      'A4f AnimatedPressable (animatedProps on Pressable) with uppercase Text + empty field',
      'HARBOR INVOICE',
      () => [
        iosHome(),
        pushed(
          wrap(
            { animatedProps: {} },
            pressWrap(
              {},
              text('harbor invoice', { style: { textTransform: 'uppercase' } }),
              wrappedField(),
            ),
          ),
        ),
      ],
      'PASS',
      'ios',
    ],
  ]));
