// The scan over every React renderer's roots, and the record of what the last scan reached.
// No function here keeps the record in a local: the app's code can start a scan inside a running one,
// and the outer scan must then read and write the record that replaced its own.
import type { RootScanCoverage, RootScanError, RootScanReason } from '../contracts.js';
import { qaData } from './read.js';
import type { DevtoolsHook, RootSet, ScanBounds, ScanCell, ScanEnv, ScanRecord } from './types.js';

// IDs 1 to this are scanned beside the hook's registered ones, so a registry that omits one of them
// does not hide its roots.
export const MAX_RENDERER_IDS = 20;
export const MAX_REGISTERED_RENDERER_IDS = 100;
// Ends a scan early only when no registry is usable; the record then stays unfinished.
export const EARLY_EXIT_EMPTY_STREAK = 3;

type Visit = (fiber: unknown, rendererId: number, root?: unknown) => unknown;

export const newScan = (): ScanRecord => ({
  rendererErrors: 0,
  erroredRendererIds: [],
  extraRootsError: false,
  visited: {},
  finished: false,
  errors: [],
});

const noteScanError = (
  cell: ScanCell,
  rendererId: number,
  phase: RootScanError['phase'],
  error: unknown,
  bounds?: ScanBounds | null,
): void => {
  let message: string;
  if (bounds && bounds.private) message = 'Capture refused';
  else
    try {
      const thrown = error as { message?: unknown } | null | undefined;
      message = String(thrown && thrown.message != null ? thrown.message : thrown).slice(0, 200);
    } catch {
      message = 'unreadable error';
    }
  if (cell.scan.errors.length < 5) cell.scan.errors.push({ rendererId, phase, message });
};

export const scanCoverage = (
  cell: ScanCell,
  env: ScanEnv,
  bounds?: ScanBounds | null,
): RootScanCoverage => {
  const reasons: RootScanReason[] = [];
  let registryIds = [] as number[] | null;
  const hook = env.hook() as DevtoolsHook | null | undefined;
  const renderers = hook && hook.renderers;
  if (bounds && bounds.private && !renderers) registryIds = null;
  if (renderers) {
    if (typeof renderers.keys !== 'function' || typeof renderers.forEach !== 'function') {
      registryIds = null;
    } else {
      try {
        const iterator: Iterator<unknown> =
          bounds && bounds.private ? Map.prototype.keys.call(renderers) : renderers.keys();
        if (!iterator || typeof iterator.next !== 'function') {
          registryIds = null;
        } else {
          let iterations = 0;
          while (registryIds !== null) {
            if (bounds && env.now() >= bounds.deadline) {
              registryIds = null;
              break;
            }
            const step = iterator.next();
            if (!step || typeof step !== 'object' || typeof step.done !== 'boolean') {
              registryIds = null;
              break;
            }
            if (step.done) break;
            if (++iterations > MAX_REGISTERED_RENDERER_IDS || typeof step.value !== 'number') {
              registryIds = null;
              break;
            }
            if (registryIds.indexOf(step.value) === -1) registryIds.push(step.value);
            if (registryIds.length > MAX_REGISTERED_RENDERER_IDS) registryIds = null;
          }
        }
      } catch {
        registryIds = null;
      }
      if (registryIds !== null && !(bounds && bounds.private)) {
        try {
          let forEachIterations = 0;
          renderers.forEach((_value, id) => {
            if (registryIds === null) return;
            if (++forEachIterations > MAX_REGISTERED_RENDERER_IDS || typeof id !== 'number') {
              registryIds = null;
              return;
            }
            if (registryIds.indexOf(id) === -1) registryIds.push(id);
            if (registryIds.length > MAX_REGISTERED_RENDERER_IDS) registryIds = null;
          });
        } catch {
          registryIds = null;
        }
      }
    }
  }
  const addReason = (reason: RootScanReason): void => {
    if (reasons.indexOf(reason) === -1) reasons.push(reason);
  };
  if (cell.scan.rendererErrors > 0 || registryIds === null) addReason('renderer-error');
  if (!cell.scan.finished) addReason('root-enumeration-incomplete');
  const unscannedRendererIds: number[] = [];
  if (registryIds !== null) {
    for (let i = 0; i < registryIds.length; i++) {
      const id = registryIds[i]!;
      if (!cell.scan.visited[id]) unscannedRendererIds.push(id);
    }
    if (unscannedRendererIds.length > 0) addReason('renderers-unscanned');
  }
  return {
    reasons,
    registeredRendererIds: registryIds,
    unscannedRendererIds,
    erroredRendererIds: cell.scan.erroredRendererIds.slice(0, MAX_REGISTERED_RENDERER_IDS),
    rendererErrors: cell.scan.rendererErrors,
    extraRootsError: cell.scan.extraRootsError === true,
    scanFinished: cell.scan.finished === true,
    scanErrors: cell.scan.errors.slice(),
  };
};

// Answers no IDs for a registry that cannot be iterated or is over the limit, which leaves the numeric
// range to the scan. A key that is not a number is skipped.
export const registeredRendererIds = (hook: DevtoolsHook | null | undefined): number[] => {
  try {
    if (!hook || !hook.renderers || typeof hook.renderers.keys !== 'function') return [];
    const iterator = hook.renderers.keys();
    if (!iterator || typeof iterator.next !== 'function') return [];
    const ids: number[] = [];
    let step: IteratorResult<unknown>;
    let iterations = 0;
    while (!(step = iterator.next()).done) {
      if (++iterations > MAX_REGISTERED_RENDERER_IDS) return [];
      const id = step.value;
      if (typeof id === 'number' && ids.indexOf(id) === -1) ids.push(id);
    }
    return ids;
  } catch {
    return [];
  }
};

const rendererIdsToScan = (hook: DevtoolsHook): { ids: number[]; usingRegisteredIds: boolean } => {
  const ids = registeredRendererIds(hook);
  const usingRegisteredIds = ids.length > 0;
  for (let id = 1; id <= MAX_RENDERER_IDS; id++) if (ids.indexOf(id) === -1) ids.push(id);
  return { ids, usingRegisteredIds };
};

// The first renderer that has roots. That is often an overlay renderer, not the app's.
export const activeRenderer = (
  cell: ScanCell,
  env: ScanEnv,
  bounds?: ScanBounds | null,
): { rendererId: number; roots: RootSet } | null => {
  cell.scan = newScan();
  const hook = env.hook() as DevtoolsHook | null | undefined;
  if (!hook || typeof hook.getFiberRoots !== 'function') return null;
  const { ids, usingRegisteredIds } = rendererIdsToScan(hook);
  let emptyStreak = 0;
  for (let index = 0; index < ids.length; index++) {
    if (bounds && env.now() >= bounds.deadline) return null;
    const rendererId = ids[index]!;
    cell.scan.visited[rendererId] = true;
    try {
      const roots = hook.getFiberRoots(rendererId);
      if (roots && roots.size > 0) return { rendererId, roots };
      if (!usingRegisteredIds) {
        emptyStreak++;
        if (emptyStreak >= EARLY_EXIT_EMPTY_STREAK && rendererId >= 5) return null;
      }
    } catch (error) {
      if (!usingRegisteredIds) emptyStreak++;
      cell.scan.rendererErrors++;
      cell.scan.erroredRendererIds.push(rendererId);
      noteScanError(cell, rendererId, 'roots', error, bounds);
    }
  }
  cell.scan.finished = true;
  return null;
};

export const fiberOfInstance = (instance: unknown): unknown => {
  if (!instance || typeof instance !== 'object') return null;
  const held = instance as { _reactInternals?: unknown; _reactInternalFiber?: unknown };
  if (held._reactInternals) return held._reactInternals;
  if (held._reactInternalFiber) return held._reactInternalFiber;
  // Both keys, because an iterator has a `return` of its own.
  if ('return' in instance && 'child' in instance) return instance;
  return null;
};

// A truthy answer from `visit` ends the scan and is returned. One failing renderer or resolver is
// recorded and does not end it.
export const scanRoots = (
  cell: ScanCell,
  env: ScanEnv,
  visit: Visit,
  bounds?: ScanBounds | null,
): unknown => {
  cell.scan = newScan();
  const hook = env.hook() as DevtoolsHook | null | undefined;
  let rootVisits = 0;
  if (hook && typeof hook.getFiberRoots === 'function') {
    const { ids, usingRegisteredIds } = rendererIdsToScan(hook);
    let emptyStreak = 0;
    let abortedEarly = false;
    for (let index = 0; index < ids.length; index++) {
      if (bounds && env.now() >= bounds.deadline) return null;
      const rendererId = ids[index]!;
      cell.scan.visited[rendererId] = true;
      let roots: RootSet | null | undefined;
      try {
        roots = hook.getFiberRoots(rendererId);
      } catch (error) {
        if (!usingRegisteredIds) emptyStreak++;
        cell.scan.rendererErrors++;
        cell.scan.erroredRendererIds.push(rendererId);
        noteScanError(cell, rendererId, 'roots', error, bounds);
        continue;
      }
      try {
        if (roots && roots.size) {
          emptyStreak = 0;
          const iterator = roots.values();
          let step: IteratorResult<{ readonly current?: unknown } | null | undefined>;
          while (!(step = iterator.next()).done) {
            if (bounds && (++rootVisits > 100 || env.now() >= bounds.deadline)) return null;
            // Each use reads the iterator's value again: the app's getter can throw on a later read.
            const current =
              bounds && bounds.private
                ? qaData(step.value, 'current')
                : step.value && step.value.current;
            if (bounds && bounds.private && (!current || typeof current !== 'object'))
              throw new Error('Capture refused');
            if (current) {
              const result = visit(current, rendererId, step.value);
              if (result) return result;
            }
          }
        } else if (!usingRegisteredIds) {
          emptyStreak++;
          if (emptyStreak >= EARLY_EXIT_EMPTY_STREAK && rendererId >= 5) {
            abortedEarly = true;
            break;
          }
        }
      } catch (error) {
        if (!usingRegisteredIds) emptyStreak++;
        cell.scan.rendererErrors++;
        cell.scan.erroredRendererIds.push(rendererId);
        noteScanError(cell, rendererId, 'walk', error, bounds);
      }
    }
    if (!abortedEarly) cell.scan.finished = true;
  }
  // Extra roots come after React's own renderers, so a registered portal never outranks them, and
  // carry renderer ID -1. A private scan refuses them: the resolver is app code.
  try {
    const resolve = env.extraRoots();
    if (typeof resolve === 'function') {
      if (bounds && bounds.private) throw new Error('Capture refused');
      const instances: unknown = resolve();
      if (Array.isArray(instances)) {
        for (let index = 0; index < instances.length; index++) {
          if (bounds && (++rootVisits > 100 || env.now() >= bounds.deadline)) {
            cell.scan.finished = false;
            return null;
          }
          const fiber = fiberOfInstance(instances[index]);
          if (fiber) {
            const result = visit(fiber, -1);
            if (result) return result;
          }
        }
      }
    }
  } catch (error) {
    cell.scan.rendererErrors++;
    cell.scan.extraRootsError = true;
    noteScanError(cell, -1, 'extra-roots', error, bounds);
  }
  return null;
};
