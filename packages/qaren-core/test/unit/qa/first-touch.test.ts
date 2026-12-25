// QaReN's injected capture program over a modelled React tree. It names the controls under a scroll view
// that takes the first touch while the keyboard is open, and never repeats the app's own prop value.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { captureQaReact } from '../../../dist/qa/react-capture.js';
import { buildFiber, createSandbox } from '../helpers/inject-harness.js';

type Tree = { host?: string; name?: string; props?: Record<string, unknown>; children?: Tree[] };
const responder = {
  onScrollShouldSetResponder() {
    return true;
  },
};
const scroll = (props: Record<string, unknown>, ...children: Tree[]): Tree => ({
  host: 'RCTScrollView',
  props: { ...responder, ...props },
  children,
});
const button = (id: string): Tree => ({
  host: 'RCTView',
  props: { testID: id, accessibilityRole: 'button', onPress() {} },
});
const plain = (...children: Tree[]): Tree => ({ host: 'RCTView', props: {}, children });

function build(node: Tree, parent: any = null): any {
  const fiber = buildFiber(
    { hostType: node.host, name: node.name, props: node.props ?? {} } as any,
    parent,
  );
  fiber.tag = node.host ? 5 : 0;
  let last: any;
  for (const child of node.children ?? []) {
    const f = build(child, fiber);
    if (last) last.sibling = f;
    else fiber.child = f;
    last = f;
  }
  return fiber;
}
async function read(tree: Tree) {
  const root = build(tree);
  const sandbox = createSandbox({ fiberRoot: root });
  sandbox.Date = { now: () => 1000 };
  const stable = { current: root };
  sandbox.__REACT_DEVTOOLS_GLOBAL_HOOK__.getFiberRoots = (id: number) =>
    id === 1 ? new Set([stable]) : new Set();
  const client: any = {
    isConnected: true,
    withPrivateHelperWorld: (run: any) => run(async (e: string) => vm.runInContext(e, sandbox)),
  };
  const seen = await captureQaReact(client, false);
  return Object.fromEntries(
    seen.interactive!.map((d: any) => [d.testID, d.firstTouch ?? 'control']),
  );
}
// A dev renderer's frozen prop: a bound identity getter, as React Native's deepFreeze leaves it.
function frozen(props: Record<string, unknown>) {
  const o: Record<string, unknown> = {};
  function identity(v: unknown) {
    return v;
  }
  function throwOnImmutableMutation() {
    throw Error('frozen');
  }
  for (const [k, v] of Object.entries(props))
    Object.defineProperty(o, k, {
      enumerable: true,
      get: identity.bind(null, v),
      set: throwOnImmutableMutation.bind(null, k),
    });
  return Object.freeze(o);
}
const cases: [string, Tree, Record<string, string>][] = [
  ['the prop is absent', scroll({}, button('send')), { send: 'scroll-view' }],
  [
    'never',
    scroll({ keyboardShouldPersistTaps: 'never' }, button('send')),
    { send: 'scroll-view' },
  ],
  [
    'handled',
    scroll({ keyboardShouldPersistTaps: 'handled' }, button('send')),
    { send: 'control' },
  ],
  ['always', scroll({ keyboardShouldPersistTaps: 'always' }, button('send')), { send: 'control' }],
  [
    'handled inside a default one',
    scroll({}, scroll({ keyboardShouldPersistTaps: 'handled' }, button('send'))),
    { send: 'scroll-view' },
  ],
  [
    'a header beside a default one',
    plain(button('header'), scroll({}, button('send'))),
    { header: 'control', send: 'scroll-view' },
  ],
  [
    'a Modal under a default one',
    scroll({}, { host: 'RCTModalHostView', props: {}, children: [button('send')] }),
    { send: 'scroll-view' },
  ],
  [
    'a gesture-handler button',
    scroll(
      {},
      {
        name: 'RectButton',
        props: { testID: 'send', onPress() {} },
        children: [{ host: 'RNGestureHandlerButton', props: { testID: 'send' } }],
      },
    ),
    { send: 'unknown' },
  ],
  [
    'a gesture-handler detector host in front',
    scroll(
      {},
      {
        name: 'Pressable',
        props: { testID: 'send', onPress() {} },
        children: [
          {
            host: 'RNGestureHandlerDetector',
            props: {},
            children: [{ host: 'RCTView', props: { testID: 'send' } }],
          },
        ],
      },
    ),
    { send: 'unknown' },
  ],
  [
    'a JavaScript Pressable composite',
    scroll(
      {},
      {
        name: 'Pressable',
        props: { testID: 'send', onPress() {} },
        children: [{ host: 'RCTView', props: { testID: 'send', onClick() {} } }],
      },
    ),
    { send: 'scroll-view' },
  ],
  [
    'a button role without a press handler',
    scroll({}, { host: 'RCTView', props: { testID: 'send', accessibilityRole: 'button' } }),
    { send: 'unknown' },
  ],
  [
    'pan responder off',
    scroll({ disableScrollViewPanResponder: true }, button('send')),
    { send: 'control' },
  ],
  [
    'a native scroll view without React Native’s responder',
    { host: 'RCTScrollView', props: {}, children: [button('send')] },
    { send: 'control' },
  ],
];
for (const [name, tree, expected] of cases)
  test(`the first touch at a control: ${name}`, async () =>
    assert.deepEqual(await read(tree), expected));
test('frozen dev props read the same', async () => {
  const tree = scroll({}, button('send'));
  tree.props = frozen({ ...responder, keyboardShouldPersistTaps: 'handled' });
  assert.deepEqual(await read(tree), { send: 'control' });
  tree.props = frozen({ ...responder });
  assert.deepEqual(await read(tree), { send: 'scroll-view' });
});
test('an app getter is not run and reads as unknown', async () => {
  const tree = scroll({}, button('send'));
  let ran = 0;
  tree.props = Object.defineProperty({ ...responder }, 'keyboardShouldPersistTaps', {
    enumerable: true,
    get() {
      ran += 1;
      return 'handled';
    },
  });
  assert.deepEqual(await read(tree), { send: 'unknown' });
  assert.equal(ran, 0);
});
