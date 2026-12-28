// GH #789: a scan that stopped early or could not read the renderer registry
// must not look like a finished scan of an app with nothing mounted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildFiber, createSandbox } from './helpers/inject-harness.js';

const SPARSE_RENDERER_ID = 7;

function verdictFor(hook: { renderers?: unknown }, mounted: boolean) {
  const sandbox = createSandbox();
  const root = buildFiber({ name: 'App' });
  sandbox.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    ...hook,
    getFiberRoots: (id: number) =>
      mounted && id === SPARSE_RENDERER_ID ? new Set([{ current: root }]) : new Set(),
  };
  return JSON.parse(sandbox.__QAREN.getTree({ interactiveOnly: true })).verdict;
}

test('#789 malformed renderers registry + sparse root >5: the scan reads as incomplete', () => {
  const verdict = verdictFor({ renderers: { keys: 1 } }, true);
  assert.equal(verdict.state, 'failed');
  assert.deepEqual(verdict.reasons, [
    'no-renderer',
    'renderer-error',
    'root-enumeration-incomplete',
  ]);
});

test('#789 missing renderers registry + sparse root >5: the scan reads as incomplete', () => {
  const verdict = verdictFor({}, true);
  assert.equal(verdict.state, 'failed');
  assert.deepEqual(verdict.reasons, ['no-renderer', 'root-enumeration-incomplete']);
});

test('#789 complete empty scan with a usable registry reports only the missing renderer', () => {
  const verdict = verdictFor({ renderers: new Map([[1, {}]]) }, false);
  assert.deepEqual(verdict.reasons, ['no-renderer']);
});
