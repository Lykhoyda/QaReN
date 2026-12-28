import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {
  HELPERS_VERSION,
  INJECTED_HELPERS,
  REACT_READY_PROBE_JS,
} from '../../dist/injected-helpers.js';

/**
 * Create a VM sandbox with mock React DevTools globals.
 * The INJECTED_HELPERS IIFE reads from globalThis.__REACT_DEVTOOLS_GLOBAL_HOOK__
 * to find the fiber root.
 */
function createSandbox(opts = {}) {
  const sandbox = {
    globalThis: {},
    Array,
    Object,
    JSON,
    Map,
    WeakSet,
    Error,
    Date,
    parseInt,
    parseFloat,
    typeof: undefined,
    console: { log() {}, error() {}, warn() {}, info() {}, debug() {} },
    String,
    Number,
    Boolean,
    RegExp,
    Symbol,
    Set,
    Promise,
    setTimeout,
    clearTimeout,
  };
  // Share the globalThis reference
  sandbox.globalThis = sandbox;

  // Set up React DevTools hook with a mock fiber root
  if (opts.hook) {
    sandbox.__REACT_DEVTOOLS_GLOBAL_HOOK__ = opts.hook;
  } else if (opts.fiberRoot) {
    sandbox.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
      renderers: new Map([[1, {}]]),
      getFiberRoots: () => new Set([{ current: opts.fiberRoot }]),
    };
  }

  // Copy any extra globals
  if (opts.globals) {
    Object.assign(sandbox, opts.globals);
  }

  vm.createContext(sandbox);
  vm.runInContext(INJECTED_HELPERS, sandbox);
  return sandbox;
}

// ── M8: findActiveRenderer 1..5 probe ────────────────────────────────
// Proves the probe finds fiber roots regardless of hook.renderers population state.

const hasRoots = (sandbox) => sandbox.__QAREN.__findAllRootFibers().length > 0;

test('M8: findActiveRenderer finds root at renderer ID 1 (happy path, no regression)', () => {
  const fiber = { type: { name: 'App' }, child: null, sibling: null };
  const hook = {
    renderers: new Map([[1, {}]]),
    getFiberRoots: (id) => (id === 1 ? new Set([{ current: fiber }]) : new Set()),
  };
  const sandbox = createSandbox({ hook });
  assert.equal(hasRoots(sandbox), true);
});

test('M8: findActiveRenderer probes past empty IDs to renderer 4', () => {
  const fiber = { type: { name: 'App' }, child: null, sibling: null };
  const hook = {
    renderers: new Map(),
    getFiberRoots: (id) => (id === 4 ? new Set([{ current: fiber }]) : new Set()),
  };
  const sandbox = createSandbox({ hook });
  assert.equal(hasRoots(sandbox), true);
});

test('M8: findActiveRenderer succeeds when hook.renderers is empty (story repro)', () => {
  const fiber = { type: { name: 'App' }, child: null, sibling: null };
  const hook = {
    renderers: new Map(),
    getFiberRoots: (id) => (id === 1 ? new Set([{ current: fiber }]) : new Set()),
  };
  const sandbox = createSandbox({ hook });
  assert.equal(hasRoots(sandbox), true);
});

test('M8: findActiveRenderer returns null when no renderer 1..5 has roots', () => {
  const hook = {
    renderers: new Map(),
    getFiberRoots: () => new Set(),
  };
  const sandbox = createSandbox({ hook });
  assert.equal(hasRoots(sandbox), false);
});

test('M8: findActiveRenderer returns null when hook.getFiberRoots is missing', () => {
  const sandbox = createSandbox({ hook: { renderers: new Map() } });
  assert.equal(hasRoots(sandbox), false);
});

// ── M8 + GH #597: REACT_READY_PROBE_JS for waitForReact ────────────
// Uses registered renderer IDs when available, with M8's numeric fallback for
// hook shims whose renderer registry is empty or malformed.

function evalProbe(hook) {
  const sandbox = { __REACT_DEVTOOLS_GLOBAL_HOOK__: hook };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  return vm.runInContext(REACT_READY_PROBE_JS, sandbox);
}

test('M8 probe: returns true when fiber roots exist at renderer ID 1', () => {
  assert.equal(
    evalProbe({
      renderers: new Map(),
      getFiberRoots: (i) => (i === 1 ? new Set([{}]) : new Set()),
    }),
    true,
  );
});

test('M8 probe: returns true when fiber roots only at renderer ID 4 (renderers map empty)', () => {
  assert.equal(
    evalProbe({
      renderers: new Map(),
      getFiberRoots: (i) => (i === 4 ? new Set([{}]) : new Set()),
    }),
    true,
  );
});

test('GH #597 probe: returns true for a registered renderer above the numeric fallback cap', () => {
  assert.equal(
    evalProbe({
      renderers: new Map([
        [1, {}],
        [21, {}],
      ]),
      getFiberRoots: (i) => (i === 21 ? new Set([{}]) : new Set()),
    }),
    true,
  );
});

test('GH #597 probe: a partial renderer registry retains numeric-probe coverage', () => {
  assert.equal(
    evalProbe({
      renderers: new Map([[1, {}]]),
      getFiberRoots: (i) => (i === 2 ? new Set([{}]) : new Set()),
    }),
    true,
  );
});

test('GH #597 probe: a throwing registered renderer does not mask a later live renderer', () => {
  assert.equal(
    evalProbe({
      renderers: new Map([
        [1, {}],
        [2, {}],
      ]),
      getFiberRoots(i) {
        if (i === 1) throw new Error('renderer teardown');
        return i === 2 ? new Set([{}]) : new Set();
      },
    }),
    true,
  );
});

test('M8 probe: returns false when no renderer has fiber roots', () => {
  assert.equal(
    evalProbe({
      renderers: new Map(),
      getFiberRoots: () => new Set(),
    }),
    false,
  );
});

test('M8 probe: returns false when hook.getFiberRoots is missing', () => {
  assert.equal(evalProbe({ renderers: new Map() }), false);
});

test('M8 probe: returns false when hook itself is absent', () => {
  const sandbox = {};
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  assert.equal(vm.runInContext(REACT_READY_PROBE_JS, sandbox), false);
});

test('#321: injection replaces stale helpers with the current version', () => {
  const stale = { __v: HELPERS_VERSION - 1 };
  const sandbox = createSandbox({ globals: { __QAREN: stale } });
  assert.notEqual(sandbox.__QAREN, stale);
  assert.equal(sandbox.__QAREN.__v, HELPERS_VERSION);
  assert.equal(typeof sandbox.__QAREN.getTree, 'function');
});
