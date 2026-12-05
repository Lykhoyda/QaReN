import '../helpers/private-tmp.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import { INJECTED_HELPERS } from '../../dist/injected-helpers.js';
import { performReactTreeInput } from '../../dist/handlers/device-interact.js';
import { reapStaleFastRunner } from '../../dist/runners/qaren-ios-runner-client.js';
import { replayFlow } from '../../dist/domain/cdp-flow-replay.js';

function envelope(result: { content: Array<{ text: string }> }) {
  return JSON.parse(result.content[0]!.text) as {
    ok?: boolean;
    code?: string;
    data?: Record<string, any>;
    meta?: Record<string, any>;
    error?: string;
  };
}

test('conditional React subflows preserve focus in both directions', async () => {
  const calls: string[] = [];
  const result = await replayFlow(
    [
      { t: 'tap', id: 'outer-field' },
      {
        t: 'runFlow',
        whenVisible: 'first-condition',
        commands: [{ t: 'type', text: 'from-outer' }],
      },
      {
        t: 'runFlow',
        whenVisible: 'second-condition',
        commands: [{ t: 'tap', id: 'inner-field' }],
      },
      { t: 'type', text: 'from-inner' },
    ],
    {
      press: async (id) => calls.push(`press:${id}`),
      type: async (id, text) => calls.push(`type:${id}:${text}`),
      visibility: async () => ({ visible: true }),
      launch: async () => {},
      settle: async () => {},
    },
  );
  assert.equal(result.passed, true);
  assert.equal(result.finalFocusId, 'inner-field');
  assert.deepEqual(calls, [
    'press:outer-field',
    'type:outer-field:from-outer',
    'press:inner-field',
    'type:inner-field:from-inner',
  ]);
});

test('controlled input appends and succeeds only after exact fiber read-back', async () => {
  let value = '04';
  const client = {
    evaluate: async (expression: string) => {
      if (expression.includes('__QAREN.interact')) {
        const options = JSON.parse(expression.slice(expression.indexOf('(') + 1, -1));
        const before = value;
        value = options.text;
        return {
          value: JSON.stringify({
            controlled: true,
            handlerCalled: 'onChangeText',
            text: value,
            valueBefore: before,
          }),
        };
      }
      return { value: JSON.stringify({ value, controlled: true }) };
    },
  };
  const env = envelope(await performReactTreeInput('otp', '5', client as never));
  assert.equal(env.ok, true);
  assert.equal(value, '045');
  assert.equal(env.data?.filled, true);
  assert.equal(JSON.stringify(env).includes('045'), false, 'result must not echo entered text');
});

test('uncontrolled or secure-masked-only input refuses without mutation', async () => {
  let interacted = false;
  const client = {
    evaluate: async (expression: string) => {
      if (expression.includes('__QAREN.interact')) interacted = true;
      return { value: JSON.stringify({ value: null, controlled: false }) };
    },
  };
  const env = envelope(await performReactTreeInput('password', 'secret', client as never));
  assert.equal(env.code, 'TEXT_ENTRY_UNVERIFIED');
  assert.equal(interacted, false);
  assert.equal(JSON.stringify(env).includes('secret'), false);
});

function makeFrontmostSandbox(root: any, navState: Record<string, unknown>) {
  const sandbox: Record<string, any> = {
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
    String,
    Number,
    Boolean,
    Promise,
    setTimeout,
    clearTimeout,
    console: { log() {}, error() {}, warn() {}, info() {}, debug() {} },
    __expo_router_state__: navState,
  };
  sandbox.globalThis = sandbox;
  const roots = Array.isArray(root) ? root : [root];
  sandbox.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    renderers: new Map([[1, {}]]),
    getFiberRoots: (id: number) =>
      id === 1 ? new Set(roots.map((current) => ({ current }))) : new Set(),
  };
  vm.createContext(sandbox);
  vm.runInContext(INJECTED_HELPERS, sandbox);
  return sandbox;
}

const viewportRect = { x: 0, y: 0, width: 390, height: 844 };

interface LayoutBoundsInstance {
  getBoundingClientRect(): Record<string, number>;
  ownerDocument?: { documentElement: LayoutBoundsInstance };
  parentElement?: LayoutBoundsInstance | null;
}

function layoutStateNode(
  rect: Record<string, number>,
  viewport = viewportRect,
  parentElement: LayoutBoundsInstance | null = null,
) {
  const documentElement: LayoutBoundsInstance = {
    getBoundingClientRect: () => viewport,
  };
  return {
    canonical: {
      publicInstance: {
        ownerDocument: { documentElement },
        parentElement,
        getBoundingClientRect: () => rect,
      },
    },
  };
}

interface SceneState {
  index: number;
  routes: { key: string; name: string }[];
}

function sceneProps(
  route: { key: string; name: string },
  state: SceneState,
  isFocused = () => state.routes[state.index]?.key === route.key,
) {
  const neverInvoke = () => assert.fail('scene callbacks and renderers must not be invoked');
  return {
    screen: { name: route.name, component: neverInvoke },
    route,
    getState: neverInvoke,
    setState: neverInvoke,
    clearOptions: neverInvoke,
    navigation: { getState: () => state, isFocused },
  };
}

function routeTree(
  testID: string,
  route: string,
  state: SceneState = { index: 0, routes: [{ key: `${route}-key`, name: route }] },
) {
  const root: any = {
    type: { displayName: 'Root' },
    memoizedProps: {},
    return: null,
    child: null,
    sibling: null,
  };
  const screen: any = {
    type: { displayName: 'Screen' },
    memoizedProps: sceneProps({ key: `${route}-key`, name: route }, state),
    return: root,
    child: null,
    sibling: null,
  };
  const target: any = {
    type: { displayName: 'View' },
    memoizedProps: { testID },
    stateNode: layoutStateNode({ x: 20, y: 80, width: 120, height: 44 }),
    return: screen,
    child: null,
    sibling: null,
  };
  root.child = screen;
  screen.child = target;
  return root;
}

test('mounted prior-route IDs are not frontmost', () => {
  const state = {
    index: 1,
    routes: [
      { key: 'login-key', name: 'login' },
      { key: 'home-key', name: 'home' },
    ],
  };
  const sandbox = makeFrontmostSandbox(routeTree('coverage', 'login', state), state);
  const verdict = JSON.parse(sandbox.__QAREN.isTestIdFrontmost('coverage'));
  assert.equal(verdict.visible, false);
  assert.match(verdict.reason, /inactive mounted route/);
});

test('current-route ID is frontmost', () => {
  const state = {
    index: 1,
    routes: [
      { key: 'login-key', name: 'login' },
      { key: 'home-key', name: 'home' },
    ],
  };
  const sandbox = makeFrontmostSandbox(routeTree('coverage', 'home', state), state);
  const verdict = JSON.parse(sandbox.__QAREN.isTestIdFrontmost('coverage'));
  assert.equal(verdict.visible, true);
  assert.equal(verdict.activeRoute, 'home');
});

test('frontmost exact-ID oracle carries disabled state from the matched fiber', () => {
  const root = routeTree('save', 'home');
  root.child.child.memoizedProps.accessibilityState = { disabled: true };
  const sandbox = makeFrontmostSandbox(root, {
    index: 0,
    routes: [{ name: 'home' }],
  });
  const verdict = JSON.parse(sandbox.__QAREN.isTestIdFrontmost('save'));
  assert.equal(verdict.visible, true);
  assert.equal(verdict.disabled, true);
  assert.equal(verdict.matchCount, 1);
});

test('frontmost exact matches refuse incomplete renderer coverage', () => {
  const root = routeTree('coverage', 'home');
  const rootWithoutTarget = routeTree('other', 'home');
  const sandbox = makeFrontmostSandbox(root, {
    index: 0,
    routes: [{ name: 'home' }],
  });
  const incompleteRegistry = {
    renderers: {
      keys: () => {
        throw new Error('renderer registry is incomplete');
      },
      forEach: () => {},
    },
    getFiberRoots: (id: number) => (id === 1 ? new Set([{ current: root }]) : new Set()),
  };
  const rendererError = {
    renderers: new Map([
      [1, {}],
      [2, {}],
    ]),
    getFiberRoots: (id: number) => {
      if (id === 1) return new Set([{ current: root }]);
      if (id === 2) throw new Error('renderer teardown');
      return new Set();
    },
  };
  const unscannedRegistry = {
    renderers: {
      keys: () => new Map([[40, {}]]).keys(),
      forEach: (callback: (value: object, id: number) => void) => {
        callback({}, 1);
        callback({}, 30);
        callback({}, 40);
      },
    },
    getFiberRoots: (id: number) => {
      if (id === 1) return new Set([{ current: rootWithoutTarget }]);
      if (id === 30) return new Set([{ current: root }]);
      return new Set();
    },
  };
  const cases = [
    [
      incompleteRegistry,
      {
        reasons: ['renderer-error', 'root-enumeration-incomplete'],
        registeredRendererIds: null,
        unscannedRendererIds: [],
        erroredRendererIds: [],
        rendererErrors: 0,
        extraRootsError: false,
        scanFinished: false,
        scanErrors: [],
      },
    ],
    [
      rendererError,
      {
        reasons: ['renderer-error'],
        registeredRendererIds: [1, 2],
        unscannedRendererIds: [],
        erroredRendererIds: [2],
        rendererErrors: 1,
        extraRootsError: false,
        scanFinished: true,
        scanErrors: [{ rendererId: 2, phase: 'roots', message: 'renderer teardown' }],
      },
    ],
    [
      unscannedRegistry,
      {
        reasons: ['renderers-unscanned'],
        registeredRendererIds: [40, 1, 30],
        unscannedRendererIds: [30],
        erroredRendererIds: [],
        rendererErrors: 0,
        extraRootsError: false,
        scanFinished: true,
        scanErrors: [],
      },
    ],
  ] as const;
  for (const [hook, coverage] of cases) {
    sandbox.__REACT_DEVTOOLS_GLOBAL_HOOK__ = hook;
    const verdict = JSON.parse(sandbox.__QAREN.isTestIdFrontmost('coverage'));
    assert.deepEqual(verdict, {
      visible: false,
      code: 'ASSERTION_FAILED',
      reason: 'frontmost proof cannot cover every mounted renderer',
      coverage,
    });
  }
});

test('a target owned by an active ancestor route remains frontmost', () => {
  const state = {
    index: 1,
    routes: [
      { key: 'login-key', name: 'login' },
      {
        key: 'home-key',
        name: 'home',
        state: {
          index: 0,
          routes: [
            { key: 'feed-key', name: 'feed' },
            { key: 'settings-key', name: 'settings' },
          ],
        },
      },
    ],
  };
  const sandbox = makeFrontmostSandbox(routeTree('coverage', 'home', state), state);
  const verdict = JSON.parse(sandbox.__QAREN.isTestIdFrontmost('coverage'));
  assert.equal(verdict.visible, true);
  assert.equal(verdict.route, 'home');
  assert.equal(verdict.activeRoute, 'feed');
});

test('an invalid present modern scope getter cannot borrow a valid legacy getter', () => {
  for (const getter of [
    null,
    undefined,
    0,
    () => {
      throw new Error('unreadable');
    },
  ]) {
    const root = routeTree('coverage', 'home');
    const navigation = root.child.memoizedProps.navigation;
    navigation.dangerouslyGetState = navigation.getState;
    navigation.getState = getter;
    const sandbox = makeFrontmostSandbox(root, { index: 0, routes: [{ name: 'home' }] });
    const verdict = JSON.parse(sandbox.__QAREN.isTestIdFrontmost('coverage'));
    assert.equal(verdict.visible, false);
    assert.equal(verdict.code, 'ASSERTION_FAILED');
    assert.equal(verdict.matchCount, 1);
  }
});

test('ownerless multi-route content cannot borrow ownership from ordinary route props', () => {
  const root = routeTree('coverage', 'home');
  root.child.memoizedProps = { screen: 'home', route: { key: 'home-key', name: 'home' } };
  const sandbox = makeFrontmostSandbox(root, {
    index: 1,
    routes: [{ name: 'login' }, { name: 'home' }],
  });
  const verdict = JSON.parse(sandbox.__QAREN.isTestIdFrontmost('coverage'));
  assert.equal(verdict.visible, false);
  assert.match(verdict.reason, /no route owner/);
  assert.equal(verdict.route, undefined);
  assert.equal(verdict.activeRoute, 'home');
  assert.equal(verdict.matchCount, 1);
});

test('a per-screen header follows the route it renders, not the scene around it', async (t) => {
  const home = { key: 'home-key', name: 'home' };
  const detail = { key: 'detail-key', name: 'detail' };
  for (const covered of [true, false]) {
    await t.test(covered ? 'covered card' : 'top card', () => {
      const state = { index: covered ? 1 : 0, routes: [home, detail] };
      const root = routeTree('coverage', 'home', state);
      // @react-navigation/stack renders the card header outside SceneView with
      // the documented header props of the screen it belongs to.
      root.child.memoizedProps = {
        route: home,
        navigation: {
          getState: () => state,
          isFocused: () => state.routes[state.index]?.key === home.key,
        },
        options: {},
        layout: { width: 390, height: 844 },
      };
      const sandbox = makeFrontmostSandbox(root, {
        index: covered ? 1 : 0,
        routes: [{ name: 'home' }, { name: 'detail' }],
      });
      const verdict = JSON.parse(sandbox.__QAREN.isTestIdFrontmost('coverage'));
      assert.equal(verdict.visible, !covered);
      assert.equal(verdict.route, 'home');
      if (covered) assert.match(verdict.reason, /inactive mounted route/);
    });
  }
});

test('cyclic and over-budget ancestry cannot establish absence of a scene owner', async (t) => {
  for (const cyclic of [true, false]) {
    await t.test(cyclic ? 'cycle' : 'budget', () => {
      const root = routeTree('coverage', 'home');
      root.child.memoizedProps = {};
      if (cyclic) root.child.return = root.child;
      else {
        let parent = root.child;
        for (let index = 0; index < 1001; index++) {
          parent.return = { memoizedProps: {}, return: null };
          parent = parent.return;
        }
      }
      const sandbox = makeFrontmostSandbox(root, { index: 0, routes: [{ name: 'home' }] });
      const verdict = JSON.parse(sandbox.__QAREN.isTestIdFrontmost('coverage'));
      assert.equal(verdict.visible, false);
      assert.equal(verdict.code, 'ASSERTION_FAILED');
      assert.equal(verdict.matchCount, 1);
    });
  }
});

test('unavailable navigation proof is typed and does not skip runFlow commands', async () => {
  const sandbox = makeFrontmostSandbox(routeTree('coverage', 'home'), {
    error: 'No navigation state',
  });
  const verdict = JSON.parse(sandbox.__QAREN.isTestIdFrontmost('coverage'));
  assert.equal(verdict.visible, false);
  assert.equal(verdict.code, 'ASSERTION_FAILED');

  let nestedPresses = 0;
  const replay = await replayFlow(
    [
      {
        t: 'runFlow',
        whenVisible: 'coverage',
        commands: [{ t: 'tap', id: 'nested-action' }],
      },
    ],
    {
      press: async () => {
        nestedPresses++;
      },
      type: async () => {},
      visibility: async () => verdict,
      launch: async () => {},
      settle: async () => {},
    },
  );
  assert.equal(replay.passed, false);
  assert.equal(replay.failureCode, 'ASSERTION_FAILED');
  assert.equal(nestedPresses, 0);
});

test('an inactive mounted modal does not mask the current route', () => {
  const root = routeTree('coverage', 'home');
  root.child.sibling = {
    type: { displayName: 'Modal' },
    memoizedProps: { visible: false },
    return: root,
    child: null,
    sibling: null,
  };
  const sandbox = makeFrontmostSandbox(root, {
    index: 0,
    routes: [{ name: 'home' }],
  });
  const verdict = JSON.parse(sandbox.__QAREN.isTestIdFrontmost('coverage'));
  assert.equal(verdict.visible, true);
  assert.equal(verdict.modalCount, 0);
});

test('stacked visible modal roots fail closed when ordering is unavailable', () => {
  const backgroundModal: any = {
    type: { displayName: 'Modal' },
    memoizedProps: { visible: true },
    return: null,
    child: null,
    sibling: null,
  };
  const target: any = {
    type: { displayName: 'View' },
    memoizedProps: { testID: 'covered-action' },
    return: backgroundModal,
    child: null,
    sibling: null,
  };
  backgroundModal.child = target;
  const foregroundModal = {
    type: { displayName: 'Modal' },
    memoizedProps: { visible: true },
    return: null,
    child: null,
    sibling: null,
  };
  const sandbox = makeFrontmostSandbox([backgroundModal, foregroundModal], {
    index: 0,
    routes: [{ name: 'home' }],
  });

  const verdict = JSON.parse(sandbox.__QAREN.isTestIdFrontmost('covered-action'));
  assert.equal(verdict.visible, false);
  assert.equal(verdict.code, 'ASSERTION_FAILED');
  assert.equal(verdict.modalCount, 2);
});

// React double-buffers fibers: after a commit, a child collected from the
// current tree can carry a .return pointing at an ancestor's alternate.
function modalAlternateSubtree(root: any, testID: string) {
  const modalHost: any = {
    type: { displayName: 'RCTModalHostView' },
    memoizedProps: { visible: true },
    return: root,
    child: null,
    sibling: null,
  };
  const modalHostAlternate: any = {
    type: { displayName: 'RCTModalHostView' },
    memoizedProps: { visible: true },
    return: root,
    child: null,
    sibling: null,
  };
  modalHost.alternate = modalHostAlternate;
  modalHostAlternate.alternate = modalHost;
  modalHost.child = {
    type: { displayName: 'View' },
    memoizedProps: { testID },
    return: modalHostAlternate,
    child: null,
    sibling: null,
  };
  return modalHost;
}

function modalAlternateTree(testID: string) {
  const root: any = {
    type: { displayName: 'Root' },
    memoizedProps: {},
    return: null,
    child: null,
    sibling: null,
  };
  root.child = modalAlternateSubtree(root, testID);
  return root;
}

test('a modal-hosted target reached through the host fiber alternate is frontmost', () => {
  const root = modalAlternateTree('otp_email-pressable');
  const sandbox = makeFrontmostSandbox(root, { index: 0, routes: [{ name: 'Home' }] });
  const verdict = JSON.parse(sandbox.__QAREN.isTestIdFrontmost('otp_email-pressable'));
  assert.equal(verdict.visible, true);
  assert.equal(verdict.modalCount, 1);
  assert.equal(verdict.matchCount, 1);
});

test('a target genuinely behind the active modal stays refused when the host has an alternate', () => {
  const root = modalAlternateTree('otp_email-pressable');
  root.child.sibling = {
    type: { displayName: 'View' },
    memoizedProps: { testID: 'behind_the_modal' },
    return: root,
    child: null,
    sibling: null,
  };
  const sandbox = makeFrontmostSandbox(root, { index: 0, routes: [{ name: 'Home' }] });
  const verdict = JSON.parse(sandbox.__QAREN.isTestIdFrontmost('behind_the_modal'));
  assert.equal(verdict.visible, false);
  assert.match(verdict.reason, /behind the active modal/);
  assert.equal(verdict.matchCount, 1);
});

test('an ordinary non-modal target is unaffected by ancestor alternates', () => {
  const root = routeTree('coverage', 'home');
  const screen = root.child;
  const screenAlternate: any = {
    type: { displayName: 'Screen' },
    memoizedProps: screen.memoizedProps,
    return: root,
    child: null,
    sibling: null,
  };
  screen.alternate = screenAlternate;
  screenAlternate.alternate = screen;
  screen.child.return = screenAlternate;
  const sandbox = makeFrontmostSandbox(root, { index: 0, routes: [{ name: 'home' }] });
  const verdict = JSON.parse(sandbox.__QAREN.isTestIdFrontmost('coverage'));
  assert.equal(verdict.visible, true);
  assert.equal(verdict.matchCount, 1);
});

test('duplicate IDs in separate subtrees stay ambiguous when ancestors have alternates', () => {
  const root = modalAlternateTree('otp_email-pressable');
  const duplicate: any = {
    type: { displayName: 'View' },
    memoizedProps: { testID: 'otp_email-pressable' },
    return: root,
    child: null,
    sibling: null,
  };
  root.child.sibling = duplicate;
  const sandbox = makeFrontmostSandbox(root, { index: 0, routes: [{ name: 'Home' }] });
  const verdict = JSON.parse(sandbox.__QAREN.isTestIdFrontmost('otp_email-pressable'));
  assert.equal(verdict.visible, false);
  assert.match(verdict.reason, /ambiguous across mounted React trees/);
  assert.equal(verdict.matchCount, 2);
});

test('propagated testIDs on one fiber lineage remain one logical match', () => {
  const root = routeTree('coverage', 'home');
  const propagated = {
    type: { displayName: 'HostView' },
    memoizedProps: { testID: 'coverage' },
    stateNode: layoutStateNode({ x: 20, y: 80, width: 120, height: 44 }),
    return: root.child.child,
    child: null,
    sibling: null,
  };
  root.child.child.child = propagated;
  const sandbox = makeFrontmostSandbox(root, {
    index: 0,
    routes: [{ name: 'home' }],
  });
  const verdict = JSON.parse(sandbox.__QAREN.isTestIdFrontmost('coverage'));
  assert.equal(verdict.visible, true);
});

test('frontmost scan-budget exhaustion is a typed proof failure', () => {
  const root: any = {
    type: { displayName: 'Root' },
    memoizedProps: {},
    return: null,
    child: null,
    sibling: null,
  };
  let cursor = root;
  for (let index = 0; index < 40_001; index++) {
    const fiber = {
      type: { displayName: 'View' },
      memoizedProps: {},
      return: root,
      child: null,
      sibling: null,
    };
    cursor.sibling = fiber;
    cursor = fiber;
  }
  const sandbox = makeFrontmostSandbox(root, { index: 0, routes: [{ name: 'home' }] });
  const verdict = JSON.parse(sandbox.__QAREN.isTestIdFrontmost('coverage'));
  assert.equal(verdict.visible, false);
  assert.equal(verdict.code, 'ASSERTION_FAILED');
  assert.equal(verdict.truncated, true);
});

const IOS_UDID = 'B5E71CBD-D1F7-46C6-944C-28FF15F773B4';

test('an expired deadline skips grace and still settles runner cleanup', async () => {
  const controller = new AbortController();
  controller.abort(new Error('deadline'));
  const signals: string[] = [];
  let probes = 0;
  let killSettled = false;
  let cleared = false;
  await reapStaleFastRunner({
    signal: controller.signal,
    getState: () => ({
      pid: 123,
      port: 456,
      deviceId: IOS_UDID,
      processBirth: 'birth',
      instanceId: 'instance',
    }),
    probeProcessBirth: () => {
      probes += 1;
      return probes < 3 || !killSettled
        ? { status: 'present', birth: { pid: 123, token: 'birth' } }
        : { status: 'absent' };
    },
    sendSignal: (_pid, signal) => signals.push(signal),
    sleep: async (ms) => {
      if (ms === 50) killSettled = true;
      else await new Promise<void>(() => {});
    },
    clearState: () => {
      cleared = true;
    },
  });
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
  assert.equal(cleared, true);
});
