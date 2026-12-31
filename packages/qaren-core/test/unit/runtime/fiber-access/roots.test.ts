import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  activeRenderer,
  fiberOfInstance,
  newScan,
  scanCoverage,
  scanRoots,
} from '../../../../dist/runtime/fiber-access/roots.js';
import { baseScan } from './base-implementation.ts';

// The root scan's move to a typed module changes nothing: it answers as the base declarations do, including which
// renderers it reads, in which order, and what the scan record says afterwards.
type World = {
  renderers?: number[];
  // Root names per renderer ID, or 'throws' for a renderer that fails to answer.
  // An object is handed to the scan as the renderer's root set.
  roots?: Record<number, string[] | 'throws' | 'unreadable' | object>;
  extra?: () => unknown;
  clockStep?: number;
  deadline?: number;
  private?: boolean;
};

const WORLDS: Record<string, World> = {
  'a registry with two renderers': { renderers: [1, 2], roots: { 1: ['a'], 2: ['b', 'c'] } },
  'sparse IDs beyond the numeric range': { renderers: [7, 41], roots: { 41: ['far'] } },
  'no registry, so the empty streak ends the scan early': { roots: { 9: ['never read'] } },
  'a renderer that throws from getFiberRoots': {
    renderers: [1, 2],
    roots: { 1: 'throws', 2: ['b'] },
  },
  'roots that throw while they are walked': {
    renderers: [1, 2],
    roots: { 1: 'unreadable', 2: ['b'] },
  },
  'extra roots beside the renderers': {
    renderers: [1],
    roots: { 1: ['a'] },
    extra: () => [{ _reactInternals: 'portal' }, null, { _reactInternalFiber: 'legacy' }],
  },
  'an extra-roots resolver that throws': {
    renderers: [1],
    roots: { 1: ['a'] },
    extra: () => {
      throw new Error('resolver failed');
    },
  },
  'a private scan, which refuses extra roots': {
    renderers: [1],
    roots: { 1: ['a'] },
    extra: () => [{ _reactInternals: 'portal' }],
    private: true,
    deadline: 100,
  },
  'a deadline that falls during the scan': {
    renderers: [1, 2],
    roots: { 1: ['a'], 2: ['b'] },
    clockStep: 1,
    deadline: 3,
  },
  'more than a hundred roots under bounds': {
    renderers: [1],
    roots: { 1: Array.from({ length: 101 }, (_, index) => `root-${index}`) },
    deadline: 100,
  },
  'no hook roots at all': { renderers: [1], roots: {} },
};

function app(world: World) {
  const reads: number[] = [];
  let now = 0;
  const hook = {
    renderers: world.renderers && new Map(world.renderers.map((id) => [id, {}])),
    getFiberRoots(id: number) {
      reads.push(id);
      const held = world.roots?.[id];
      if (held === 'throws') throw new Error(`renderer ${id} failed`);
      if (held === 'unreadable') {
        return {
          size: 1,
          values() {
            throw new Error(`renderer ${id} unreadable`);
          },
        };
      }
      if (held && !Array.isArray(held)) return held;
      return new Set(((held ?? []) as string[]).map((name) => ({ current: { name } })));
    },
  };
  const bounds =
    world.deadline === undefined ? undefined : { deadline: world.deadline, private: world.private };
  const clock = () => (now += world.clockStep ?? 0);
  return { hook, extra: world.extra, bounds, clock, reads };
}

type Visit = (fiber: unknown, rendererId: number) => unknown;

function baseRun(world: World) {
  const { hook, extra, bounds, clock, reads } = app(world);
  const base = baseScan(
    { __REACT_DEVTOOLS_GLOBAL_HOOK__: hook, __QAREN_EXTRA_ROOTS__: extra },
    clock,
  );
  return {
    walk: (visit: Visit) => base.iterateAllRoots!(visit, bounds),
    active: () => base.findActiveRenderer!(bounds) as { rendererId: number } | null,
    record: () => base.record!(),
    coverage: () => base.rootScanCoverage!(bounds),
    reads,
  };
}

function typedRun(world: World) {
  const { hook, extra, bounds, clock, reads } = app(world);
  const cell = { scan: newScan() };
  const env = { hook: () => hook, extraRoots: () => extra, now: clock };
  return {
    walk: (visit: Visit) => scanRoots(cell, env, visit, bounds),
    active: () => activeRenderer(cell, env, bounds),
    record: () => cell.scan,
    coverage: () => scanCoverage(cell, env, bounds),
    reads,
  };
}

function observe(run: ReturnType<typeof typedRun>, what: 'walk' | 'active') {
  const visited: unknown[] = [];
  const answer =
    what === 'walk'
      ? run.walk((fiber, rendererId) => {
          visited.push([fiber, rendererId]);
          return null;
        })
      : run.active()?.rendererId;
  return JSON.parse(
    JSON.stringify({
      answer: answer ?? null,
      visited,
      record: run.record(),
      coverage: run.coverage(),
      reads: run.reads,
    }),
  );
}

for (const [label, world] of Object.entries(WORLDS)) {
  test(`R1: the scan answers as the base does for ${label}`, () => {
    for (const what of ['walk', 'active'] as const) {
      assert.deepEqual(observe(typedRun(world), what), observe(baseRun(world), what), what);
    }
  });
}

test('R1: extra roots are walked after the renderers and carry renderer ID -1', () => {
  const run = typedRun(WORLDS['extra roots beside the renderers']!);
  assert.deepEqual(observe(run, 'walk').visited, [
    [{ name: 'a' }, 1],
    ['portal', -1],
    ['legacy', -1],
  ]);
});

test('R1: a user instance gives its fiber only in the three accepted shapes', () => {
  const fiber = { return: null, child: null };
  for (const instance of [
    null,
    3,
    {},
    { return() {} },
    fiber,
    { _reactInternals: fiber },
    { _reactInternalFiber: fiber },
  ]) {
    assert.equal(fiberOfInstance(instance), baseScan().extractFiberFromInstance!(instance));
  }
});

test('R1: a root iterator value that throws on a later read is read as often as on the base', () => {
  for (const throwsAt of [1, 2, 3, Infinity]) {
    for (const bounds of [undefined, { deadline: 100, private: true }]) {
      const [typed, base] = [typedRun, baseRun].map((start) => {
        let valueReads = 0;
        const root = { current: { name: 'once' } };
        const world: World = {
          renderers: [1],
          deadline: bounds?.deadline,
          private: bounds?.private,
          roots: {
            1: {
              size: 1,
              values() {
                let done = false;
                return {
                  next() {
                    if (done) return { done: true, value: undefined };
                    done = true;
                    return {
                      done: false,
                      get value() {
                        if (++valueReads >= throwsAt) throw new Error('value unreadable');
                        return root;
                      },
                    };
                  },
                };
              },
            },
          },
        };
        return { ...observe(start(world), 'walk'), valueReads };
      });
      assert.deepEqual(typed, base, `throws at read ${throwsAt}, private ${bounds !== undefined}`);
    }
  }
});
