// Intent: `✓ "X" is not on screen` reaches a verdict beside hidden mounted views, and stays unsure beside one it
// cannot read. Each case runs the injected program, the capture and the walk; nothing here sets which words the app
// compared.
import '../../helpers/private-tmp.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { captureScreen } from '../../../dist/qa/capture.js';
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

const checkOf = (words: string) => `1. Wait for "note-screen"\n✓ "${words}" is not on screen\n`;
type Tree = () => Fiber[];

// One plan against one app: the native tree holds only the pushed screen, as iOS and Android leave the rest out.
async function run(words: string, tree: Tree, shown: Props[] = []) {
  const parsed = parsePlan(checkOf(words));
  assert.ok(parsed.blocks);
  const f = walker(
    [],
    scriptedJudge(() => assert.fail('an absence check needs no model')),
  );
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
    const nodes = [
      app,
      { ...front, type: 'Other', identifier: 'note-screen', label: '' },
      { ...front, ref: '@title', type: 'StaticText', identifier: undefined, label: 'New note' },
      ...shown.map((props, i) => ({ ...front, ref: `@s${i}`, identifier: undefined, ...props })),
    ].map(({ presence: _, ...node }, index) => ({ ...node, index }));
    return captureScreen({
      requirePrivateInputs: true,
      native: async () =>
        ({
          ...native,
          presenceCapture: undefined,
          nodes,
          snapshotVerdict: { ...native.snapshotVerdict, nodeCount: nodes.length },
        }) as never,
      react: () =>
        captureQaReact(
          client as never,
          options?.platformPresence === true || options?.typography === true,
          (options as { absent?: string })?.absent,
        ),
    });
  };
  const ledger = await runPlan(parsed.blocks, f.deps);
  const row = ledger.steps.filter((step) => step.line === 2).at(-1);
  if (row?.outcome === 'pass') return 'PASS';
  const reason = row?.reason ?? ledger.failure?.error ?? '';
  if (/still mounted but not shown/.test(reason)) return 'mounted';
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
    'react',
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

test('an absence check beside hidden views reaches its verdict through the real path', async () => {
  const seen = await Promise.all(cases.map(([, words, tree]) => run(words, tree)));
  assert.deepEqual(
    Object.fromEntries(cases.map(([name], i) => [name, seen[i]])),
    Object.fromEntries(cases.map(([name, , , expected]) => [name, expected])),
  );
});
