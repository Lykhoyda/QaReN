// GH #944 / #1057: a scan that missed a renderer says so in the verdict, and
// an unreadable style or a failing walk never stops the scan.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildFiber, createSandbox } from './helpers/inject-harness.js';

const app = () =>
  buildFiber({ name: 'App', children: [{ name: 'Pressable', props: { testID: 'target' } }] });

function read(sandbox: ReturnType<typeof createSandbox>) {
  const tree = JSON.parse(sandbox.__QAREN.getTree({ interactiveOnly: true }));
  assert.equal(tree.interactive[0].testID, 'target');
  return tree.verdict;
}

test('the verdict discloses a throwing renderer that was never registered', () => {
  const sandbox = createSandbox();
  const root = app();
  sandbox.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    renderers: new Map([[1, {}]]),
    getFiberRoots: (id: number) => {
      if (id === 3) throw new Error('renderer teardown');
      return id === 1 ? new Set([{ current: root }]) : new Set();
    },
  };
  const verdict = read(sandbox);
  assert.equal(verdict.state, 'degraded');
  assert.deepEqual(verdict.reasons, ['renderer-error']);
  assert.equal(verdict.rendererErrors, 1);
});

test('the verdict discloses a registry with an unreadable renderer id', () => {
  const sandbox = createSandbox({ fiberRoot: app() });
  sandbox.__REACT_DEVTOOLS_GLOBAL_HOOK__.renderers = new Map<number | string, object>([
    [1, {}],
    ['qa', {}],
  ]);
  const verdict = read(sandbox);
  assert.equal(verdict.state, 'degraded');
  assert.deepEqual(verdict.reasons, ['renderer-error']);
  assert.equal(verdict.rendererErrors, 0);
});

test('the verdict discloses a throwing extra-roots resolver', () => {
  const sandbox = createSandbox({ fiberRoot: app() });
  sandbox.__QAREN_EXTRA_ROOTS__ = () => {
    throw new Error('qa');
  };
  const verdict = read(sandbox);
  assert.equal(verdict.state, 'degraded');
  assert.deepEqual(verdict.reasons, ['renderer-error']);
});

test('a walk that throws in one renderer does not stop the next one', () => {
  const sandbox = createSandbox();
  const [broken, live] = [app(), app()];
  sandbox.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    renderers: new Map([
      [1, {}],
      [2, {}],
    ]),
    getFiberRoots: (id: number) =>
      id <= 2 ? new Set([{ current: id === 1 ? broken : live }]) : new Set(),
  };
  const found = sandbox.__QAREN.__forEachRootFiber((fiber: unknown) => {
    if (fiber === broken) throw new Error('qa-walk');
    return fiber;
  });
  assert.equal(found, live);
});

test('a display getter that throws on an ancestor view does not hide the field beneath it', () => {
  const style = {
    get display() {
      throw new Error('display getter');
    },
  };
  const root = buildFiber({
    hostType: 'RCTView',
    props: { style },
    children: [
      { hostType: 'RCTTextInput', props: { testID: 'target', value: 'kept', onChangeText() {} } },
    ],
  });
  Object.assign(root, { tag: 5 });
  const sandbox = createSandbox({ fiberRoot: root });
  assert.equal(JSON.parse(sandbox.__QAREN.readInputValue('target')).value, 'kept');
});
