import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { INJECTED_HELPERS } from '../../dist/injected-helpers.js';

type Fiber = {
  tag: number;
  type: string | { displayName?: string; name?: string };
  memoizedProps: Record<string, unknown>;
  memoizedState?: unknown;
  stateNode?: {
    isFocused?: () => boolean;
    canonical?: { publicInstance?: { isFocused?: () => boolean } };
  };
  child: Fiber | null;
  sibling: Fiber | null;
  return: Fiber | null;
  alternate?: Fiber | null;
};

function makeFiber(
  type: Fiber['type'],
  memoizedProps: Record<string, unknown> = {},
  memoizedState?: unknown,
): Fiber {
  return {
    tag: typeof type === 'string' ? 5 : 0,
    type,
    memoizedProps,
    memoizedState,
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

function wrap(parent: Fiber, count: number): Fiber {
  let current = parent;
  for (let index = 0; index < count; index += 1) {
    current = appendChild(current, makeFiber({ displayName: `CssInterop.View${index}` }));
  }
  return current;
}

function createAgent(
  rootOrRoots: Fiber | Fiber[],
  options: { onGetFiberRoots?: (rendererId: number) => void } = {},
) {
  const roots = Array.isArray(rootOrRoots) ? rootOrRoots : [rootOrRoots];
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
  sandbox.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    renderers: new Map(roots.map((_, index) => [index + 1, {}])),
    getFiberRoots: (rendererId: number) => {
      options.onGetFiberRoots?.(rendererId);
      const root = roots[rendererId - 1];
      return root ? new Set([{ current: root }]) : new Set();
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(INJECTED_HELPERS, sandbox);
  return {
    evaluate: async (expression: string): Promise<{ value?: unknown; error?: unknown }> => {
      try {
        return { value: vm.runInContext(expression, sandbox) };
      } catch (error) {
        return { error };
      }
    },
    readInputValue(testID: string): Record<string, unknown> {
      return JSON.parse(
        vm.runInContext(`__QAREN.readInputValue(${JSON.stringify(testID)})`, sandbox) as string,
      ) as Record<string, unknown>;
    },
    setInputValue(testID: string, text: string): Record<string, unknown> {
      const args = `${JSON.stringify(testID)}, ${JSON.stringify(text)}`;
      return JSON.parse(vm.runInContext(`__QAREN.setInputValue(${args})`, sandbox) as string);
    },
  };
}

const UNBOUND_READ = { value: null, controlled: false, focused: false };

function assertRefused(root: Fiber, testID: string, error: string) {
  const agent = createAgent(root);
  assert.deepEqual(agent.readInputValue(testID), { __agent_error: error });
  assert.deepEqual(agent.setInputValue(testID, 'unsafe'), { set: false, reason: 'unbound' });
}

test('typeText keeps the proven shallow wrapped-field path typeable', () => {
  const calls: string[] = [];
  const root = makeFiber('Root');
  const wrapper = appendChild(root, makeFiber({ displayName: 'TextField' }, { testID: 'email' }));
  appendChild(
    wrap(wrapper, 6),
    makeFiber('AndroidTextInput', {
      testID: 'email',
      value: '',
      onChangeText(value: string) {
        calls.push(value);
      },
    }),
  );

  const agent = createAgent(root);

  assert.deepEqual(agent.setInputValue('email', 'hello'), { set: true });
  assert.deepEqual(calls, ['hello']);
});

test('typeText collapses a stock TextInput composite and host that share one onChangeText', () => {
  const calls: string[] = [];
  const onChangeText = (value: string) => {
    calls.push(value);
  };
  const root = makeFiber('Root');
  const userProps = { testID: 'login_email', value: 'a', editable: true, onChangeText };
  const composite = appendChild(root, makeFiber({ displayName: 'TextInput' }, { ...userProps }));
  composite.tag = 11;
  appendChild(
    composite,
    makeFiber('RCTSinglelineTextInputView', { ...userProps, onChange() {}, text: 'a' }),
  );

  const agent = createAgent(root);

  assert.deepEqual(agent.setInputValue('login_email', 'b'), { set: true });
  assert.deepEqual(calls, ['b']);
});

test('typeText keeps a stock-shaped composite and host ambiguous when they own distinct onChangeText functions', () => {
  const calls: string[] = [];
  const outer = (value: string) => {
    calls.push(`outer:${value}`);
  };
  const inner = (value: string) => {
    calls.push(`inner:${value}`);
  };
  const root = makeFiber('Root');
  const composite = appendChild(
    root,
    makeFiber({ displayName: 'TextInput' }, { testID: 'login_email', onChangeText: outer }),
  );
  composite.tag = 11;
  appendChild(
    composite,
    makeFiber('RCTSinglelineTextInputView', { testID: 'login_email', onChangeText: inner }),
  );

  assertRefused(root, 'login_email', 'Ambiguous typeText resolution');
  assert.deepEqual(calls, []);
});

test('typeText searches every same-testID match and selects the sole typeable target', () => {
  const calls: string[] = [];
  const root = makeFiber('Root');
  appendChild(root, makeFiber({ displayName: 'View' }, { testID: 'shared' }));
  appendChild(
    root,
    makeFiber('AndroidTextInput', {
      testID: 'shared',
      value: '',
      onChangeText(value: string) {
        calls.push(value);
      },
    }),
  );

  const agent = createAgent(root);

  assert.deepEqual(agent.setInputValue('shared', 'chosen'), { set: true });
  assert.deepEqual(calls, ['chosen']);
});

test('typeText readback resolves the same deep controlled target as mutation', () => {
  const root = makeFiber('Root');
  appendChild(root, makeFiber('View', { testID: 'shared-readback' }));
  const wrapper = appendChild(root, makeFiber('View', { testID: 'shared-readback' }));
  const input = appendChild(
    wrap(wrapper, 28),
    makeFiber('AndroidTextInput', {
      testID: 'shared-readback',
      value: '',
      onChangeText(value: string) {
        input.memoizedProps.value = value;
      },
    }),
  );
  const agent = createAgent(root);

  assert.deepEqual(agent.readInputValue('shared-readback'), {
    value: '',
    controlled: true,
    focused: false,
  });
  assert.deepEqual(agent.setInputValue('shared-readback', 'verified'), { set: true });
  assert.deepEqual(agent.readInputValue('shared-readback'), {
    value: 'verified',
    controlled: true,
    focused: false,
  });
});

test('typeText and readInputValue share one budget on a screen-sized tree', () => {
  const root = makeFiber('Root');
  for (let index = 0; index < 600; index += 1) {
    appendChild(root, makeFiber('View', { testID: `row-${index}` }));
  }
  const calls: string[] = [];
  appendChild(
    wrap(appendChild(root, makeFiber('View', { testID: 'screen-email-pressable' })), 3),
    makeFiber('AndroidTextInput', {
      testID: 'screen-email',
      value: 'qa.user@example.com',
      onChangeText(value: string) {
        calls.push(value);
      },
    }),
  );
  const agent = createAgent(root);

  assert.deepEqual(agent.readInputValue('screen-email'), {
    value: 'qa.user@example.com',
    controlled: true,
    focused: false,
  });
  assert.deepEqual(agent.setInputValue('screen-email', 'typed'), { set: true });
  assert.deepEqual(calls, ['typed']);
});

test('typeText mutates and reads back a controlled field beyond the former 100000 work limit', () => {
  const root = makeFiber('Root');
  let tail = appendChild(root, makeFiber('View'));
  for (let index = 1; index < 40000; index += 1) {
    const next = makeFiber('View');
    next.return = root;
    tail.sibling = next;
    tail = next;
  }
  const calls: string[] = [];
  const input = makeFiber('AndroidTextInput', {
    testID: 'large-screen-field',
    value: '',
    onChangeText(value: string) {
      calls.push(value);
      input.memoizedProps.value = value;
    },
  });
  input.return = root;
  tail.sibling = input;
  const agent = createAgent(root);

  assert.deepEqual(agent.setInputValue('large-screen-field', 'Example street'), { set: true });
  assert.deepEqual(calls, ['Example street']);
  assert.deepEqual(agent.readInputValue('large-screen-field'), {
    value: 'Example street',
    controlled: true,
    focused: false,
  });
});

test('readInputValue reports focused from the host isFocused oracle', () => {
  const root = makeFiber('Root');
  const focused = appendChild(
    root,
    makeFiber('AndroidTextInput', {
      testID: 'focused-email',
      value: 'a',
      onChangeText() {},
    }),
  );
  focused.stateNode = { isFocused: () => true };
  const fabric = appendChild(
    root,
    makeFiber('AndroidTextInput', {
      testID: 'fabric-email',
      value: 'b',
      onChangeText() {},
    }),
  );
  fabric.stateNode = { canonical: { publicInstance: { isFocused: () => true } } };
  const agent = createAgent(root);

  assert.deepEqual(agent.readInputValue('focused-email'), {
    value: 'a',
    controlled: true,
    focused: true,
  });
  assert.deepEqual(agent.readInputValue('fabric-email'), {
    value: 'b',
    controlled: true,
    focused: true,
  });
});

test('readInputValue still refuses when its own read budget is exhausted', () => {
  const root = makeFiber('Root');
  let tail = appendChild(root, makeFiber('View', { testID: 'row-0' }));
  for (let index = 1; index < 150000; index += 1) {
    const next = makeFiber('View', { testID: `row-${index}` });
    next.return = root;
    tail.sibling = next;
    tail = next;
  }

  assertRefused(root, 'row-0', 'typeText resolution truncated');
});

test('typing through a wrapper testID writes and reads back the same controlled input', () => {
  const root = makeFiber('Root');
  const wrapper = appendChild(root, makeFiber('View', { testID: 'replay-wrapper' }));
  const input = appendChild(
    wrap(wrapper, 28),
    makeFiber('AndroidTextInput', {
      value: '04',
      onChangeText(value: string) {
        input.memoizedProps.value = value;
      },
    }),
  );
  const agent = createAgent(root);

  assert.equal(agent.readInputValue('replay-wrapper').value, '04');
  assert.deepEqual(agent.setInputValue('replay-wrapper', '045'), { set: true });
  assert.equal(agent.readInputValue('replay-wrapper').value, '045');
});

test('typeText types through a box-none wrapper testID onto the inner input', () => {
  const root = makeFiber('Root');
  const wrapper = appendChild(
    root,
    makeFiber('View', { testID: 'box_none_field', pointerEvents: 'box-none' }),
  );
  const input = appendChild(
    wrapper,
    makeFiber('AndroidTextInput', {
      value: '',
      onChangeText(value: string) {
        input.memoizedProps.value = value;
      },
    }),
  );
  const agent = createAgent(root);

  assert.deepEqual(agent.setInputValue('box_none_field', 'abc'), { set: true });
  assert.equal(input.memoizedProps.value, 'abc');
});

test('typeText searches matching fibers across every registered renderer', () => {
  const calls: string[] = [];
  const inertRoot = makeFiber('Root');
  appendChild(inertRoot, makeFiber('View', { testID: 'cross-renderer' }));
  const typeableRoot = makeFiber('Root');
  appendChild(
    typeableRoot,
    makeFiber('AndroidTextInput', {
      testID: 'cross-renderer',
      value: '',
      onChangeText(value: string) {
        calls.push(value);
      },
    }),
  );

  const agent = createAgent([inertRoot, typeableRoot]);

  assert.deepEqual(agent.setInputValue('cross-renderer', 'second-renderer'), { set: true });
  assert.deepEqual(calls, ['second-renderer']);
});

test('typeText reaches a NativeWind-style input beyond sixteen wrapper layers', () => {
  const calls: string[] = [];
  const root = makeFiber('Root');
  const wrapper = appendChild(root, makeFiber({ displayName: 'TextField' }, { testID: 'deep' }));
  appendChild(
    wrap(wrapper, 28),
    makeFiber(
      { displayName: 'CssInterop.TextInput' },
      {
        testID: 'deep',
        value: '',
        onChangeText(value: string) {
          calls.push(value);
        },
      },
    ),
  );

  const agent = createAgent(root);

  assert.deepEqual(agent.setInputValue('deep', 'landed'), { set: true });
  assert.deepEqual(calls, ['landed']);
});

test('typeText reaches the number input inside a phone-style compound field', () => {
  const typed: string[] = [];
  const root = makeFiber('Root');
  const phone = appendChild(root, makeFiber({ displayName: 'PhoneField' }, { testID: 'phone' }));
  appendChild(phone, makeFiber({ displayName: 'CountrySelect' }, { onPress() {} }));
  appendChild(
    wrap(phone, 20),
    makeFiber('AndroidTextInput', {
      testID: 'phone',
      value: '',
      onChangeText(value: string) {
        typed.push(value);
      },
    }),
  );

  const agent = createAgent(root);

  assert.deepEqual(agent.setInputValue('phone', '15112345678'), { set: true });
  assert.deepEqual(typed, ['15112345678']);
});

test('typeText refuses mixed onChangeText and onChange logical targets', () => {
  const calls: string[] = [];
  const root = makeFiber('Root');
  appendChild(
    root,
    makeFiber('AndroidTextInput', {
      testID: 'mixed-handlers',
      onChangeText(value: string) {
        calls.push(`text:${value}`);
      },
    }),
  );
  appendChild(
    root,
    makeFiber('AndroidTextInput', {
      testID: 'mixed-handlers',
      onChange(event: { nativeEvent: { text: string } }) {
        calls.push(`event:${event.nativeEvent.text}`);
      },
    }),
  );

  assertRefused(root, 'mixed-handlers', 'Ambiguous typeText resolution');
  assert.deepEqual(calls, []);
});

test('typeText refuses generic onChange on a non-text host', () => {
  const calls: unknown[] = [];
  const root = makeFiber('Root');
  const wrapper = appendChild(root, makeFiber('View', { testID: 'switch-field' }));
  appendChild(
    wrapper,
    makeFiber('Switch', {
      value: '',
      onChange(event: unknown) {
        calls.push(event);
      },
    }),
  );

  const agent = createAgent(root);

  assert.deepEqual(agent.readInputValue('switch-field'), UNBOUND_READ);
  assert.deepEqual(agent.setInputValue('switch-field', 'unsafe'), {
    set: false,
    reason: 'unbound',
  });
  assert.deepEqual(calls, []);
});

test('typeText admits generic onChange on a native text-input host', () => {
  const calls: string[] = [];
  const root = makeFiber('Root');
  appendChild(
    root,
    makeFiber('AndroidTextInput', {
      testID: 'event-input',
      value: '',
      onChange(event: { nativeEvent: { text: string } }) {
        calls.push(event.nativeEvent.text);
      },
    }),
  );

  const agent = createAgent(root);

  assert.deepEqual(agent.setInputValue('event-input', 'safe'), { set: true });
  assert.deepEqual(calls, ['safe']);
});

test('typeText refuses mixed component-name candidates without preferring a host input', () => {
  const calls: string[] = [];
  const root = makeFiber('Root');
  appendChild(
    root,
    makeFiber(
      { displayName: 'FormControl' },
      {
        testID: 'mixed-components',
        onChangeText(value: string) {
          calls.push(`custom:${value}`);
        },
      },
    ),
  );
  appendChild(
    root,
    makeFiber('AndroidTextInput', {
      testID: 'mixed-components',
      onChangeText(value: string) {
        calls.push(`native:${value}`);
      },
    }),
  );

  assertRefused(root, 'mixed-components', 'Ambiguous typeText resolution');
  assert.deepEqual(calls, []);
});

test('typeText keeps shared functions with different handler contracts ambiguous', () => {
  const calls: unknown[] = [];
  const shared = (value: unknown) => calls.push(value);
  const root = makeFiber('Root');
  const wrapper = appendChild(
    root,
    makeFiber(
      { displayName: 'TextField' },
      {
        testID: 'cross-contract',
        onChangeText: shared,
      },
    ),
  );
  appendChild(wrapper, makeFiber('AndroidTextInput', { onChange: shared }));

  assertRefused(root, 'cross-contract', 'Ambiguous typeText resolution');
  assert.deepEqual(calls, []);
});

test('typeText refuses when distinct typeable same-testID fields remain ambiguous', () => {
  const calls: string[] = [];
  const root = makeFiber('Root');
  for (const suffix of ['first', 'second']) {
    appendChild(
      root,
      makeFiber('AndroidTextInput', {
        testID: 'duplicate',
        onChangeText(value: string) {
          calls.push(`${suffix}:${value}`);
        },
      }),
    );
  }

  assertRefused(root, 'duplicate', 'Ambiguous typeText resolution');
  assert.deepEqual(calls, []);
});

test('typeText does not collapse distinct sibling fields that share one handler', () => {
  const calls: string[] = [];
  const sharedHandler = (value: string) => calls.push(value);
  const root = makeFiber('Root');
  appendChild(
    root,
    makeFiber('AndroidTextInput', { testID: 'duplicate', onChangeText: sharedHandler }),
  );
  appendChild(
    root,
    makeFiber('AndroidTextInput', { testID: 'duplicate', onChangeText: sharedHandler }),
  );

  assertRefused(root, 'duplicate', 'Ambiguous typeText resolution');
  assert.deepEqual(calls, []);
});

test('typeText preserves distinct wrapper and host handlers as ambiguous', () => {
  const calls: string[] = [];
  const root = makeFiber('Root');
  const wrapper = appendChild(
    root,
    makeFiber(
      { displayName: 'TextField' },
      { testID: 'compound', onChangeText: (value: string) => calls.push(`outer:${value}`) },
    ),
  );
  appendChild(
    wrapper,
    makeFiber('AndroidTextInput', {
      onChangeText: (value: string) => calls.push(`inner:${value}`),
    }),
  );

  assertRefused(root, 'compound', 'Ambiguous typeText resolution');
  assert.deepEqual(calls, []);
});

test('typeText refuses on a cyclic subtree without firing a partial candidate', () => {
  const calls: string[] = [];
  const root = makeFiber('Root');
  const wrapper = appendChild(root, makeFiber('View', { testID: 'cyclic' }));
  const first = appendChild(wrapper, makeFiber('View'));
  const input = appendChild(
    first,
    makeFiber('AndroidTextInput', {
      onChangeText(value: string) {
        calls.push(value);
      },
    }),
  );
  input.sibling = first;

  assertRefused(root, 'cyclic', 'typeText resolution truncated');
  assert.deepEqual(calls, []);
});

test('typeText charges ownership return cycles to the shared resolution context', () => {
  const calls: string[] = [];
  const root = makeFiber('Root');
  const wrapper = appendChild(root, makeFiber('View', { testID: 'return-cycle' }));
  const input = appendChild(
    wrapper,
    makeFiber('AndroidTextInput', {
      onChangeText(value: string) {
        calls.push(value);
      },
    }),
  );
  input.return = input;

  assertRefused(root, 'return-cycle', 'typeText resolution truncated');
  assert.deepEqual(calls, []);
});

test('typeText reports cycle truncation before ambiguity', () => {
  const calls: string[] = [];
  const root = makeFiber('Root');
  const wrapper = appendChild(root, makeFiber('View', { testID: 'cyclic-field' }));
  const first = appendChild(
    wrapper,
    makeFiber('AndroidTextInput', {
      onChangeText: (value: string) => calls.push(`first:${value}`),
    }),
  );
  const second = appendChild(
    wrapper,
    makeFiber('AndroidTextInput', {
      onChangeText: (value: string) => calls.push(`second:${value}`),
    }),
  );
  second.sibling = first;

  assertRefused(root, 'cyclic-field', 'typeText resolution truncated');
  assert.deepEqual(calls, []);
});

test('typeText refuses when its documented total-work limit is exhausted', () => {
  const calls: string[] = [];
  const root = makeFiber('Root');
  const wrapper = appendChild(root, makeFiber('View', { testID: 'huge' }));
  appendChild(
    wrap(wrapper, 100000),
    makeFiber('AndroidTextInput', {
      onChangeText(value: string) {
        calls.push(value);
      },
    }),
  );

  assertRefused(root, 'huge', 'typeText resolution truncated');
  assert.deepEqual(calls, []);
});

test('typeText stops root enumeration when the first root exhausts the shared limit', () => {
  const firstRoot = makeFiber('Root');
  wrap(appendChild(firstRoot, makeFiber('View', { testID: 'first-root-field' })), 150_000);
  const roots = [firstRoot];
  for (let index = 1; index < 25; index += 1) roots.push(makeFiber('Root'));
  const rootCalls: number[] = [];
  const agent = createAgent(roots, { onGetFiberRoots: (rendererId) => rootCalls.push(rendererId) });

  assert.deepEqual(agent.readInputValue('first-root-field'), {
    __agent_error: 'typeText resolution truncated',
  });
  assert.deepEqual(rootCalls, [1]);
});

test('typeText shares one work limit across selector and candidate discovery', () => {
  const calls: string[] = [];
  const root = makeFiber('Root');
  let current = root;
  for (let index = 0; index < 90000; index += 1) {
    current = appendChild(current, makeFiber('View'));
  }
  const wrapper = appendChild(current, makeFiber('View', { testID: 'combined-budget' }));
  appendChild(
    wrap(wrapper, 42000),
    makeFiber('AndroidTextInput', {
      onChangeText(value: string) {
        calls.push(value);
      },
    }),
  );

  assertRefused(root, 'combined-budget', 'typeText resolution truncated');
  assert.deepEqual(calls, []);
});

test('typeText refuses truthfully when no handler exists', () => {
  const root = makeFiber('Root');
  const wrapper = appendChild(root, makeFiber('View', { testID: 'inert' }));
  wrap(wrapper, 25);

  const agent = createAgent(root);

  assert.deepEqual(agent.readInputValue('inert'), UNBOUND_READ);
  assert.deepEqual(agent.setInputValue('inert', 'unused'), { set: false, reason: 'unbound' });
});

test('typeText matches a testID with its exact case only', () => {
  const calls: string[] = [];
  const root = makeFiber('Root');
  appendChild(
    root,
    makeFiber('AndroidTextInput', {
      testID: 'Continue-Btn',
      value: '',
      onChangeText(value: string) {
        calls.push(value);
      },
    }),
  );

  assertRefused(root, 'continue-btn', 'Component not found');
  assert.deepEqual(calls, []);
});

test('clearInputValue empties only a focused controlled input and returns no value', async () => {
  const calls: string[] = [];
  const root = makeFiber('Root');
  const field = (testID: string, props: Record<string, unknown>, focused: boolean) => {
    const fiber = appendChild(
      root,
      makeFiber('RCTSinglelineTextInputView', {
        testID,
        onChangeText: (text: string) => calls.push(`${testID}:${text}`),
        ...props,
      }),
    );
    fiber.stateNode = { isFocused: () => focused };
  };
  field('kept-email', { value: 'kept.private@example.test' }, true);
  field('idle-email', { value: 'idle@example.test' }, false);
  field('free-email', { defaultValue: 'free@example.test' }, true);
  field('secret', { value: 'hunter2', secureTextEntry: true }, true);
  const agent = createAgent(root);
  const clear = async (testID: string) => {
    const result = await agent.evaluate(`__QAREN.clearInputValue(${JSON.stringify(testID)})`);
    assert.doesNotMatch(String(result.value), /example\.test|hunter2/);
    return JSON.parse(String(result.value));
  };

  assert.deepEqual(await clear('kept-email'), { cleared: true });
  assert.deepEqual(await clear('idle-email'), { cleared: false, reason: 'unfocused' });
  assert.deepEqual(await clear('free-email'), { cleared: false, reason: 'uncontrolled' });
  assert.deepEqual(await clear('secret'), { cleared: false, reason: 'secure' });
  assert.deepEqual(await clear('missing'), { cleared: false, reason: 'unbound' });
  assert.deepEqual(calls, ['kept-email:']);
});

test('setInputValue sends the whole value through the handler, needs no focus and returns no value', async () => {
  const calls: string[] = [];
  const root = makeFiber('Root');
  const field = (testID: string, props: Record<string, unknown>) => {
    const fiber = appendChild(
      root,
      makeFiber('RCTSinglelineTextInputView', {
        testID,
        onChangeText: (text: string) => calls.push(`${testID}:${text}`),
        ...props,
      }),
    );
    fiber.stateNode = { isFocused: () => false };
  };
  field('idle-email', { value: 'kept@example.test' });
  field('free-email', { defaultValue: 'free@example.test' });
  field('secret', { value: 'hunter2', secureTextEntry: true });
  const agent = createAgent(root);
  const set = async (testID: string) => {
    const result = await agent.evaluate(
      `__QAREN.setInputValue(${JSON.stringify(testID)}, "new.value@example.test")`,
    );
    assert.doesNotMatch(String(result.value), /example\.test|hunter2/);
    return JSON.parse(String(result.value));
  };

  assert.deepEqual(await set('idle-email'), { set: true });
  assert.deepEqual(await set('free-email'), { set: false, reason: 'uncontrolled' });
  assert.deepEqual(await set('secret'), { set: false, reason: 'secure' });
  assert.deepEqual(await set('missing'), { set: false, reason: 'unbound' });
  assert.deepEqual(calls, ['idle-email:new.value@example.test']);
});

for (const disabledProps of [
  { disabled: true },
  { editable: false },
  { readOnly: true },
  { accessibilityState: { disabled: true } },
]) {
  for (const handler of ['onChangeText', 'onChange']) {
    test(`handler writes reject ${JSON.stringify(disabledProps)} through ${handler}`, async () => {
      const calls: unknown[] = [];
      const root = makeFiber('Root');
      const props = {
        testID: 'email',
        value: 'prior',
        [handler]: (value: unknown) => calls.push(value),
      };
      const field = appendChild(root, makeFiber('RCTSinglelineTextInputView', props));
      field.stateNode = { isFocused: () => true };
      const agent = createAgent(root);

      for (const [expression, key, value] of [
        ['__QAREN.setInputValue("email", "replacement")', 'set', 'replacement'],
        ['__QAREN.clearInputValue("email")', 'cleared', ''],
      ]) {
        calls.length = 0;
        const write = async () => JSON.parse(String((await agent.evaluate(expression)).value));
        assert.deepEqual(await write(), { [key]: true });
        field.memoizedProps = { ...props, ...disabledProps };
        assert.deepEqual(await write(), { [key]: false, reason: 'disabled' });
        assert.deepEqual(JSON.parse(JSON.stringify(calls)), [
          handler === 'onChangeText' ? value : { nativeEvent: { text: value } },
        ]);
        field.memoizedProps = props;
        assert.deepEqual(await write(), { [key]: true });
        assert.equal(calls.length, 2);
      }
    });
  }
}

test('a private compare mismatch returns value-free length facts', async () => {
  // No lowercase letters, so a value slice cannot collide with the facts' own key names.
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789@.+-_';
  const random = (length: number) =>
    Array.from({ length }, () => alphabet[Math.floor(Math.random() * alphabet.length)]).join('');
  for (let round = 0; round < 200; round += 1) {
    const expected = random(3 + Math.floor(Math.random() * 30));
    const cut = Math.floor(Math.random() * expected.length);
    const observed =
      round % 4 === 0
        ? expected.toLowerCase() + (expected.toLowerCase() === expected ? 'X' : '')
        : expected.slice(0, cut) + expected.slice(cut + 1 + Math.floor(Math.random() * 3));
    const root = makeFiber('Root');
    appendChild(
      root,
      makeFiber('TextInput', { testID: 'secret-field', value: observed, onChangeText() {} }),
    );
    const options = {
      protectSecure: true,
      privateValue: true,
      valueState: true,
      compareTo: expected,
    };
    const { value } = await createAgent(root).evaluate(
      `__QAREN.readInputValue('secret-field', ${JSON.stringify(options)})`,
    );
    const read = JSON.parse(value as string);
    assert.equal(read.exact, false);
    assert.equal(read.value, null);
    assert.deepEqual(Object.keys(read.mismatch).sort(), [
      'caseEq',
      'exp',
      'len',
      'prefix',
      'suffix',
    ]);
    let prefix = 0;
    while (observed[prefix] !== undefined && observed[prefix] === expected[prefix]) prefix += 1;
    assert.deepEqual(read.mismatch, {
      len: observed.length,
      exp: expected.length,
      prefix,
      suffix: read.mismatch.suffix,
      caseEq: observed.toLowerCase() === expected.toLowerCase(),
    });
    assert.ok(
      read.mismatch.prefix + read.mismatch.suffix <= Math.min(observed.length, expected.length),
    );
    for (const field of Object.values(read.mismatch))
      assert.ok(typeof field === 'number' || typeof field === 'boolean');
    for (const secret of round % 4 === 0 ? [expected] : [expected, observed])
      for (let at = 0; at + 3 <= secret.length; at += 1)
        assert.ok(!value!.toString().includes(`"${secret.slice(at, at + 3)}`), value as string);
  }
});

test('a private compare match carries no mismatch facts', async () => {
  const root = makeFiber('Root');
  appendChild(
    root,
    makeFiber('TextInput', { testID: 'secret-field', value: 'fake-pass-0000', onChangeText() {} }),
  );
  const { value } = await createAgent(root).evaluate(
    `__QAREN.readInputValue('secret-field', ${JSON.stringify({ privateValue: true, valueState: true, compareTo: 'fake-pass-0000' })})`,
  );
  assert.deepEqual(JSON.parse(value as string), {
    value: null,
    controlled: true,
    focused: false,
    secure: false,
    privateValue: true,
    contentLength: 14,
    disabled: false,
    exact: true,
  });
});
