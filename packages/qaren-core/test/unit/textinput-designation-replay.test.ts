import '../helpers/private-tmp.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { INJECTED_HELPERS } from '../../dist/injected-helpers.js';
import { createMockClient } from '../helpers/mock-cdp-client.js';

type Fiber = {
  tag: number;
  type: string | { displayName: string };
  memoizedProps: Record<string, unknown>;
  child: Fiber | null;
  sibling: Fiber | null;
  return: Fiber | null;
  alternate: Fiber | null;
};

function fiber(type: Fiber['type'], memoizedProps: Record<string, unknown> = {}): Fiber {
  return {
    tag: typeof type === 'string' ? 5 : 0,
    type,
    memoizedProps,
    child: null,
    sibling: null,
    return: null,
    alternate: null,
  };
}

function append(parent: Fiber, child: Fiber): Fiber {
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

function replayFixture(
  options: {
    editable?: boolean;
    readOnly?: boolean;
    wrapped?: boolean;
    exactMiddle?: boolean;
    exactMiddleDisabled?: boolean;
    branchedDuplicate?: boolean;
    inputHidden?: boolean;
    inputValue?: string;
    oversizedDesignationSubtree?: boolean;
    designationFillers?: number;
    stockTextInput?: boolean;
    ownerIsInputAlternate?: boolean;
    matchPresentOnlyAsAlternate?: boolean;
    beforeDesignatedTypeDispatch?: (fixture: {
      root: Fiber;
      input: Fiber;
      designationOwner: Fiber;
      exactMiddle: Fiber | null;
    }) => void;
  } = {},
) {
  const calls = { focus: 0, press: 0, typed: [] as string[] };
  const root = fiber({ displayName: 'Root' });
  const wrapper = options.wrapped ? append(root, fiber('RCTView', { testID: 'email' })) : null;
  const exactMiddle = options.exactMiddle
    ? append(
        wrapper ?? root,
        fiber('RCTView', {
          testID: 'email',
          ...(options.exactMiddleDisabled ? { accessibilityState: { disabled: true } } : {}),
        }),
      )
    : null;
  const userProps = {
    testID: 'email',
    editable: options.editable ?? true,
    ...(options.readOnly ? { readOnly: true } : {}),
    ...(options.inputHidden ? { style: { display: 'none' } } : {}),
    value: options.inputValue ?? '',
    onFocus: () => {
      calls.focus += 1;
    },
    onChangeText: (value: string) => {
      calls.typed.push(value);
      input.memoizedProps.value = value;
    },
  };
  const composite = options.stockTextInput
    ? append(exactMiddle ?? wrapper ?? root, fiber({ displayName: 'TextInput' }, { ...userProps }))
    : null;
  if (composite) composite.tag = 11;
  const input = append(
    composite ?? exactMiddle ?? wrapper ?? root,
    fiber('RCTSinglelineTextInputView', {
      ...userProps,
      ...(composite ? { onChange: () => {}, text: userProps.value } : {}),
    }),
  );
  if (options.branchedDuplicate) {
    append(wrapper ?? root, fiber('RCTView', { testID: 'email' }));
  }
  const designationFillers = options.oversizedDesignationSubtree
    ? 21_000
    : (options.designationFillers ?? 0);
  if (designationFillers > 0) {
    const parent = wrapper ?? root;
    let tail = append(parent, fiber('RCTView', { testID: 'filler-0' }));
    for (let filler = 1; filler < designationFillers; filler++) {
      const next = fiber('RCTView', { testID: `filler-${filler}` });
      next.return = parent;
      tail.sibling = next;
      tail = next;
    }
  }
  append(
    root,
    fiber('RCTView', {
      testID: 'continue',
      onPress: () => {
        calls.press += 1;
      },
    }),
  );
  if (options.ownerIsInputAlternate && wrapper) {
    const liveOwner = wrapper;
    const staleOwner = fiber('RCTView', { testID: 'email' });
    staleOwner.alternate = liveOwner;
    liveOwner.alternate = staleOwner;
    staleOwner.child = liveOwner.child;
    staleOwner.sibling = liveOwner.sibling;
    liveOwner.sibling = null;
    staleOwner.return = root;
    root.child = staleOwner;
  }
  if (options.matchPresentOnlyAsAlternate && wrapper) {
    const extraMatch = fiber('RCTView', { testID: 'email' });
    extraMatch.alternate = input;
    extraMatch.return = wrapper;
    extraMatch.sibling = input.sibling;
    input.sibling = extraMatch;
  }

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
  sandbox.__expo_router_state__ = { routeName: 'ReplayFixture' };
  sandbox.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    renderers: new Map([[1, {}]]),
    getFiberRoots: (rendererId: number) =>
      rendererId === 1
        ? options.oversizedDesignationSubtree
          ? new Set([
              { current: root },
              { current: fiber({ displayName: 'Root' }) },
              { current: fiber({ displayName: 'Root' }) },
            ])
          : new Set([{ current: root }])
        : new Set(),
  };
  vm.createContext(sandbox);
  vm.runInContext(INJECTED_HELPERS, sandbox);

  const client = createMockClient({
    evaluate: async (expression: string) => {
      try {
        if (
          options.beforeDesignatedTypeDispatch &&
          expression.startsWith('__QAREN.interact(') &&
          JSON.parse(expression.slice(expression.indexOf('(') + 1, -1))
            .requireLiveInputDesignation === true
        ) {
          options.beforeDesignatedTypeDispatch({
            root,
            input,
            designationOwner: wrapper ?? input,
            exactMiddle,
          });
        }
        return { value: vm.runInContext(expression, sandbox) };
      } catch (error) {
        return { error };
      }
    },
    probeHelperFreshness: async () => ({ fresh: true, version: 57, probed: true }),
  });
  return { calls, input, client };
}

for (const options of [
  { secure: true, protectSecure: true },
  { privateValue: true },
  { focusOnly: true },
]) {
  test('private and focus-only input probes never read the value property', async () => {
    const fixture = replayFixture();
    fixture.input.memoizedProps.secureTextEntry = 'secure' in options;
    let reads = 0;
    Object.defineProperty(fixture.input.memoizedProps, 'value', {
      get() {
        reads++;
        throw new Error('private value was read');
      },
    });
    const result = await fixture.client.evaluate(
      `__QAREN.readInputValue("email",${JSON.stringify(options)})`,
    );
    assert.equal(result.error, undefined);
    assert.equal(JSON.parse(result.value as string).value, null);
    assert.equal(reads, 0);
  });
}

test('private non-secure value state compares inside the app without returning its value', async () => {
  const fixture = replayFixture();
  fixture.input.memoizedProps.value = 'person@example.test';
  for (const expected of ['person@example.test', 'erson@example.test', 'PERSON@example.test']) {
    const result = await fixture.client.evaluate(
      `__QAREN.readInputValue("email",${JSON.stringify({
        privateValue: true,
        protectSecure: true,
        valueState: true,
        compareTo: expected,
      })})`,
    );
    assert.equal(result.error, undefined);
    const state = JSON.parse(result.value as string);
    assert.equal(state.value, null);
    assert.equal(state.exact, expected === 'person@example.test');
    assert.equal(state.contentLength, 'person@example.test'.length);
    assert.doesNotMatch(result.value as string, /person@example|erson@example/);
  }
});

test('secure value-state probes do not access the value even for an exact comparison', async () => {
  const fixture = replayFixture();
  fixture.input.memoizedProps.secureTextEntry = true;
  let reads = 0;
  Object.defineProperty(fixture.input.memoizedProps, 'value', {
    get() {
      reads++;
      throw new Error('secure value was read');
    },
  });
  const result = await fixture.client.evaluate(
    '__QAREN.readInputValue("email",{"privateValue":true,"protectSecure":true,"valueState":true,"compareTo":"secret"})',
  );
  assert.equal(result.error, undefined);
  const state = JSON.parse(result.value as string);
  assert.equal(state.secure, true);
  assert.equal(state.contentLength, undefined);
  assert.equal(state.exact, undefined);
  assert.equal(reads, 0);
});
