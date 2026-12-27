// GH #597: every registered renderer is scanned, and an unusable or partial
// renderer registry falls back to the bounded numeric probe.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildFiber, createSandbox } from './helpers/inject-harness.js';

type Roots = Set<{ current: unknown }> | null;

const app = () =>
  new Set([
    {
      current: buildFiber({
        name: 'App',
        children: [{ name: 'Pressable', props: { testID: 'checkout', onPress() {} } }],
      }),
    },
  ]);

function readTree(renderers: unknown, getFiberRoots: (rendererId: number) => Roots) {
  const sandbox = createSandbox();
  sandbox.__REACT_DEVTOOLS_GLOBAL_HOOK__ = { renderers, getFiberRoots };
  return JSON.parse(sandbox.__QAREN.getTree({ interactiveOnly: true }));
}

function assertAppRead(tree: ReturnType<typeof readTree>, rootsSeeded = 1) {
  assert.equal(tree.error, undefined);
  assert.equal(tree.rootsSeeded, rootsSeeded);
  assert.deepEqual(
    tree.interactive.map((entry: { testID: string }) => entry.testID),
    ['checkout'],
  );
}

const registry = (...ids: number[]) => new Map(ids.map((id) => [id, {}]));

test('GH #597: empty renderer 1 does not mask the live tree in renderer 2', () => {
  const tree = readTree(registry(1, 2), (id) => (id === 2 ? app() : new Set()));
  assertAppRead(tree);
  assert.equal(tree.verdict.complete, true);
});

test('GH #597: an unusable renderer does not abort a later live renderer', () => {
  const tree = readTree(registry(1, 2), (id) => {
    if (id === 1) throw new Error('renderer is tearing down');
    return id === 2 ? app() : null;
  });
  assertAppRead(tree);
  assert.deepEqual(tree.verdict.reasons, ['renderer-error']);
});

test('GH #597: a tree without controls in the first live renderer does not mask a later one', () => {
  const tree = readTree(registry(1, 2), (id) => {
    if (id === 1) return new Set([{ current: buildFiber({ name: 'Shell' }) }]);
    return id === 2 ? app() : null;
  });
  assertAppRead(tree, 2);
});

test('GH #597: a renderers iterator that never reports done degrades to the numeric probe', () => {
  // The endless value (999) is outside the numeric probe and empty, and the
  // live root sits at a different probe ID (2): only an implementation that
  // discards the overflowing registry and falls back to the bounded numeric
  // probe can discover it.
  const endless = { keys: () => ({ next: () => ({ done: false, value: 999 }) }) };
  assertAppRead(readTree(endless, (id) => (id === 2 ? app() : new Set())));
});

test('GH #597: getTree readiness gate honors a high registered renderer after empty low IDs', () => {
  assertAppRead(readTree(registry(21), (id) => (id === 21 ? app() : new Set())));
});

test('GH #597: getTree readiness gate keeps numeric-probe coverage for a partial registry', () => {
  assertAppRead(readTree(registry(1), (id) => (id === 2 ? app() : new Set())));
});
