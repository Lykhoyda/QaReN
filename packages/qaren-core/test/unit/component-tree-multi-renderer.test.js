// B143: the component tree must walk ALL registered React renderers, not just the
// first one with roots, which on apps with Bridgeless + Reanimated (or a main +
// LogBox split) is usually the tiny LogBox shell. These tests run the injected
// helper program itself.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildFiber, createSandbox } from './helpers/inject-harness.js';

function helpersWith(hook) {
  const sandbox = createSandbox();
  sandbox.__REACT_DEVTOOLS_GLOBAL_HOOK__ = hook;
  return sandbox.__QAREN;
}

// The rows come from another vm realm, so they are copied before strict comparison.
function findAllRootFibers(hook) {
  return Array.from(helpersWith(hook).__findAllRootFibers());
}

function makeRootsMap(fibers) {
  const items = fibers.map((f) => ({ current: f }));
  return {
    size: items.length,
    values() {
      let i = 0;
      return {
        next() {
          if (i >= items.length) return { done: true, value: undefined };
          return { done: false, value: items[i++] };
        },
      };
    },
  };
}

function makeHook(rendererMap) {
  return {
    getFiberRoots(ri) {
      return rendererMap[ri] ?? null;
    },
  };
}

test('B143: no hook returns empty array', () => {
  assert.deepEqual(findAllRootFibers(null), []);
  assert.deepEqual(findAllRootFibers(undefined), []);
  assert.deepEqual(findAllRootFibers({}), []);
});

test('B143: hook without getFiberRoots returns empty', () => {
  assert.deepEqual(findAllRootFibers({ other: 'prop' }), []);
});

test('B143: single renderer with single root returns one entry', () => {
  const fiber = { tag: 'root1' };
  const hook = makeHook({ 1: makeRootsMap([fiber]) });
  const result = findAllRootFibers(hook);
  assert.equal(result.length, 1);
  assert.equal(result[0].rendererId, 1);
  assert.equal(result[0].fiber, fiber);
});

test('B143: single renderer with multiple roots returns all roots', () => {
  const f1 = { tag: 'root1-a' };
  const f2 = { tag: 'root1-b' };
  const hook = makeHook({ 1: makeRootsMap([f1, f2]) });
  const result = findAllRootFibers(hook);
  assert.equal(result.length, 2);
  assert.deepEqual(
    result.map((r) => r.rendererId),
    [1, 1],
  );
  assert.deepEqual(
    result.map((r) => r.fiber),
    [f1, f2],
  );
});

test('B143: multi-renderer (1 + 2) returns union — the B143 core case', () => {
  const logboxFiber = { tag: 'logbox-shell' };
  const appFiber1 = { tag: 'app-main' };
  const appFiber2 = { tag: 'app-secondary' };
  const hook = makeHook({
    1: makeRootsMap([logboxFiber]),
    2: makeRootsMap([appFiber1, appFiber2]),
  });
  const result = findAllRootFibers(hook);
  assert.equal(result.length, 3);
  assert.deepEqual(
    result.map((r) => r.rendererId),
    [1, 2, 2],
  );
  assert.deepEqual(
    result.map((r) => r.fiber),
    [logboxFiber, appFiber1, appFiber2],
  );
});

test('B143: sparse rendererIDs (1, 4) both included', () => {
  const f1 = { tag: 'r1' };
  const f4 = { tag: 'r4' };
  const hook = makeHook({ 1: makeRootsMap([f1]), 4: makeRootsMap([f4]) });
  const result = findAllRootFibers(hook);
  assert.equal(result.length, 2);
  assert.deepEqual(
    result.map((r) => r.rendererId),
    [1, 4],
  );
});

test('B143: empty renderer IDs are skipped', () => {
  const f2 = { tag: 'r2' };
  const hook = {
    getFiberRoots(ri) {
      if (ri === 2) return makeRootsMap([f2]);
      if (ri === 3) return { size: 0, values: () => ({ next: () => ({ done: true }) }) };
      return null;
    },
  };
  const result = findAllRootFibers(hook);
  assert.equal(result.length, 1);
  assert.equal(result[0].rendererId, 2);
});

test('B143: null root in the map is filtered out', () => {
  // Edge: getFiberRoots can hand back a Set where .values().next() returns
  // null/undefined values in pathological cases. Don't push them.
  const hook = {
    getFiberRoots(ri) {
      if (ri === 1) {
        return {
          size: 2,
          values() {
            let i = 0;
            return {
              next() {
                if (i === 0) {
                  i++;
                  return { done: false, value: null };
                }
                if (i === 1) {
                  i++;
                  return { done: false, value: { current: { tag: 'ok' } } };
                }
                return { done: true };
              },
            };
          },
        };
      }
      return null;
    },
  };
  const result = findAllRootFibers(hook);
  assert.equal(result.length, 1);
  assert.equal(result[0].fiber.tag, 'ok');
});

test('B143: root without .current is filtered out', () => {
  const hook = {
    getFiberRoots(ri) {
      if (ri === 1) {
        return {
          size: 2,
          values() {
            let i = 0;
            return {
              next() {
                if (i === 0) {
                  i++;
                  return {
                    done: false,
                    value: {
                      /* no current */
                    },
                  };
                }
                if (i === 1) {
                  i++;
                  return { done: false, value: { current: { tag: 'real' } } };
                }
                return { done: true };
              },
            };
          },
        };
      }
      return null;
    },
  };
  const result = findAllRootFibers(hook);
  assert.equal(result.length, 1);
  assert.equal(result[0].fiber.tag, 'real');
});

test('B143 A3 (Gemini 80) + Issue #126: per-renderer throw does NOT poison the union', () => {
  const hook = {
    getFiberRoots(ri) {
      if (ri === 2) throw new Error('boom');
      if (ri === 1) {
        return {
          size: 1,
          values() {
            let sent = false;
            return {
              next() {
                if (sent) return { done: true, value: undefined };
                sent = true;
                return { done: false, value: { current: { tag: 'real' } } };
              },
            };
          },
        };
      }
      return null;
    },
  };
  const result = findAllRootFibers(hook);
  assert.equal(result.length, 1);
  assert.equal(result[0].rendererId, 1);
});

test('GH #597: a renderers iterator that never reports done falls back to the numeric probe', () => {
  const f1 = { tag: 'r1' };
  const hook = {
    renderers: {
      keys: () => ({ next: () => ({ done: false, value: 1 }) }),
    },
    getFiberRoots(ri) {
      return ri === 1 ? makeRootsMap([f1]) : null;
    },
  };
  const result = findAllRootFibers(hook);
  assert.equal(result.length, 1);
  assert.equal(result[0].rendererId, 1);
  assert.equal(result[0].fiber, f1);
});

const twoRenderers = (first, second) =>
  makeHook({ 1: makeRootsMap([buildFiber(first)]), 2: makeRootsMap([buildFiber(second)]) });

test('B143: the interactive tree finds a component on a later renderer', () => {
  const helpers = helpersWith(
    twoRenderers(
      { name: 'Shell' },
      { name: 'App', children: [{ hostType: 'RCTView', props: { testID: 'cart', onPress() {} } }] },
    ),
  );
  const result = JSON.parse(helpers.getTree({ interactiveOnly: true }));
  assert.equal(result.interactive[0].testID, 'cart');
  assert.equal(result.rootsSeeded, 2);
});

test('B143 A1: an error screen on a later renderer is reported', () => {
  const helpers = helpersWith(twoRenderers({ name: 'App' }, { name: 'LogBox' }));
  assert.equal(JSON.parse(helpers.getTree({ interactiveOnly: true })).warning, 'APP_HAS_REDBOX');
});

test('B143: a wide first renderer does not use up the scan of the second', () => {
  // The target sits behind 2,100 fibers, past the 2,000 a single renderer is allowed.
  const wide = Array.from({ length: 2100 }, () => ({ hostType: 'RCTView' }));
  const helpers = helpersWith(
    twoRenderers(
      { name: 'Wide', children: wide },
      { name: 'App', children: [{ hostType: 'RCTView', props: { testID: 'cart', onPress() {} } }] },
    ),
  );
  const result = JSON.parse(helpers.getTree({ interactiveOnly: true }));
  assert.equal(result.interactive[0].testID, 'cart');
  assert.equal(result.truncated, undefined);
});
