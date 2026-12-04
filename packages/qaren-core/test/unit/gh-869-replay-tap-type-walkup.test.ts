import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import { INJECTED_HELPERS } from '../../dist/injected-helpers.js';

interface Fiber {
  tag: number;
  type: string | { displayName?: string };
  memoizedProps: Record<string, unknown>;
  child: Fiber | null;
  sibling: Fiber | null;
  return: Fiber | null;
}

function makeFiber(type: Fiber['type'], memoizedProps: Record<string, unknown> = {}): Fiber {
  return {
    tag: typeof type === 'string' ? 5 : 0,
    type,
    memoizedProps,
    child: null,
    sibling: null,
    return: null,
  };
}

function appendChild(parent: Fiber, child: Fiber): Fiber {
  child.return = parent;
  if (!parent.child) {
    parent.child = child;
    return child;
  }
  let tail = parent.child;
  while (tail.sibling) tail = tail.sibling;
  tail.sibling = child;
  return child;
}

function createAgent(
  root: Fiber,
  beforeEvaluate?: (expression: string) => void,
  navState: Record<string, unknown> = { index: 0, routes: [{ name: 'Home' }] },
  repeatRoot = false,
) {
  const sandbox: Record<string, unknown> = {
    Array,
    Object,
    JSON,
    Map,
    WeakSet,
    Set,
    Error,
    Date,
    RegExp,
    Symbol,
    parseInt,
    parseFloat,
    String,
    Number,
    Boolean,
    Promise,
    setTimeout,
    clearTimeout,
    console: { log() {}, error() {}, warn() {}, info() {}, debug() {} },
  };
  sandbox.globalThis = sandbox;
  sandbox.__expo_router_state__ = navState;
  sandbox.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    renderers: new Map([[1, {}]]),
    getFiberRoots: (id: number) =>
      id === 1
        ? new Set(repeatRoot ? [{ current: root }, { current: root }] : [{ current: root }])
        : new Set(),
  };
  vm.createContext(sandbox);
  vm.runInContext(INJECTED_HELPERS, sandbox);
  return {
    evaluate: async (expression: string): Promise<{ value?: unknown; error?: unknown }> => {
      try {
        beforeEvaluate?.(expression);
        return { value: vm.runInContext(expression, sandbox) };
      } catch (error) {
        return { error };
      }
    },
  };
}

function otpFixture() {
  const calls = { focus: 0, typed: [] as string[] };
  const root = makeFiber('Root');
  const app = appendChild(root, makeFiber({ displayName: 'App' }));
  const pressable = appendChild(
    app,
    makeFiber(
      { displayName: 'Pressable' },
      {
        testID: 'otp_email-pressable',
        onPress: () => {
          calls.focus += 1;
        },
      },
    ),
  );
  const pressableHost = appendChild(pressable, makeFiber('RCTView'));
  const inputComposite = appendChild(
    pressableHost,
    makeFiber({ displayName: 'TextInput' }, { testID: 'otp_email' }),
  );
  const inputHost = appendChild(
    inputComposite,
    makeFiber('RCTSinglelineTextInputView', { testID: 'otp_email', value: '' }),
  );
  inputHost.memoizedProps.onChangeText = (value: string): void => {
    calls.typed.push(value);
    inputHost.memoizedProps.value = value;
  };
  return { root, app, pressable, pressableHost, inputComposite, calls, inputHost };
}

test('#869 projection: interactive fallback marks a non-editable host input disabled', async () => {
  const fixture = otpFixture();
  fixture.inputHost.memoizedProps.editable = false;
  const result = await createAgent(fixture.root).evaluate(
    '__QAREN.getTree({"interactiveOnly":true})',
  );
  assert.equal(result.error, undefined);
  const data = JSON.parse(result.value as string) as {
    interactive: Array<{ testID?: string; disabled?: boolean }>;
  };
  const inputs = data.interactive.filter((entry) => entry.testID === 'otp_email');
  assert.equal(
    inputs.some((entry) => entry.disabled === true),
    true,
  );
});
