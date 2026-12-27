// GH #1057 — style keys are read directly: enumerating an exotic style object with hasOwnProperty aborted the scan.
// A capture reads pointerEvents through styleValue only when the strict reader refuses the style.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createSandbox, buildFiber } from './helpers/inject-harness.js';

// The strict reader refuses a style nested in more than 32 arrays.
function refusedByStrictReader(style: unknown): unknown {
  let nested = style;
  for (let depth = 0; depth < 33; depth++) nested = [nested];
  return nested;
}

// The host's pointerEvents as QaReN receives them; undefined means the view takes a tap.
function capturedPointerEvents(style: unknown): unknown {
  const view = buildFiber({ hostType: 'RCTView', props: { testID: 'view', style } });
  Object.assign(view, { tag: 5 });
  const sandbox = createSandbox({ fiberRoot: view });
  // A capture refuses a root object that changes between two reads.
  const roots = new Set([{ current: view }]);
  sandbox.__REACT_DEVTOOLS_GLOBAL_HOOK__.getFiberRoots = (id: number) =>
    id === 1 ? roots : new Set();
  const reply = sandbox.__QAREN.beginQaCapture();
  assert.equal(reply.state, 'ready');
  const { hosts } = JSON.parse(reply.tree).hostEvidence;
  assert.equal(hosts.length, 1);
  assert.equal(hosts[0].testID, 'view');
  return hosts[0].pointerEvents;
}

const none = { pointerEvents: 'none' };
const boxNone = { pointerEvents: 'box-none' };

test('styleValue last present array property wins, including explicit resets', () => {
  for (const [style, expected] of [
    [[none, boxNone], 'box-none'],
    [[boxNone, none], 'none'],
    [[none, { pointerEvents: undefined }], undefined],
    [[none, { pointerEvents: null }], undefined],
    [[none, {}], 'none'],
  ] as const) {
    assert.equal(capturedPointerEvents(refusedByStrictReader(style)), expected);
  }
});

test('styleValue walks nested style arrays', () => {
  for (const [style, expected] of [
    [[[none]], 'none'],
    [[[boxNone], none], 'none'],
    [[[none], boxNone], 'box-none'],
  ] as const) {
    assert.equal(capturedPointerEvents(refusedByStrictReader(style)), expected);
  }
});

test('styleValue treats a Pressable function style as undefined', () => {
  assert.equal(
    capturedPointerEvents(() => none),
    undefined,
  );
});

test('styleValue reads pointerEvents on a null-prototype style object', () => {
  const style = Object.assign(Object.create(null), none);
  assert.equal(capturedPointerEvents(refusedByStrictReader(style)), 'none');
});

test('styleValue reads pointerEvents on a proxy that has no hasOwnProperty', () => {
  const style = new Proxy(none, {
    get(target, prop, receiver) {
      if (prop === 'hasOwnProperty') throw new Error('hasOwnProperty is not a function');
      return Reflect.get(target, prop, receiver);
    },
  });
  assert.equal(capturedPointerEvents(refusedByStrictReader(style)), 'none');
});
