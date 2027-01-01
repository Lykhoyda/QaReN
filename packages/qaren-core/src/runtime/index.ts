// Entry of the typed fragment that scripts/build-injected-helpers.ts compiles
// into the injected program. It has no exports: it assigns one plain object to
// `__rt`, which the program text declares at the fragment's marker, and the
// alias block after the marker binds each name the text still calls.
// This adapter owns the scan's only state. Its functions keep the names and parameter counts that the
// public surface exposes.
import { qaDrawFacts, qaFade } from './fiber-access/draw-facts.js';
import { evidenceJson } from './fiber-access/evidence-json.js';
import { HOST_KIND_LOOKUP, hostKind, isHostFiber } from './fiber-access/host-kind.js';
import {
  descriptorValue,
  imageSourcePlaceholderFacts,
  QA_POINTER_EVENTS,
  qaData,
  qaHostType,
  qaStyleFact,
} from './fiber-access/read.js';
import {
  activeRenderer,
  EARLY_EXIT_EMPTY_STREAK,
  fiberOfInstance,
  MAX_RENDERER_IDS,
  newScan,
  scanCoverage,
  scanRoots,
} from './fiber-access/roots.js';
import type { FiberRoot, ScanBounds, ScanCell, ScanEnv } from './fiber-access/types.js';

declare let __rt: unknown;

const scanState: ScanCell = { scan: newScan() };
// Read globalThis at each call: the app can replace it. String keys, because the fragment check refuses
// identifiers that start with two underscores.
const appValue = (key: string): unknown => (globalThis as Record<string, unknown>)[key];
const env: ScanEnv = {
  hook: () => appValue('__REACT_DEVTOOLS_GLOBAL_HOOK__'),
  extraRoots: () => appValue('__QAREN_EXTRA_ROOTS__'),
  now: () => Date.now(),
};

function rootScanCoverage(bounds?: ScanBounds) {
  return scanCoverage(scanState, env, bounds);
}
function findActiveRenderer(bounds?: ScanBounds) {
  return activeRenderer(scanState, env, bounds);
}
function forEachRootFiber(visit: (fiber: unknown, rendererId: number, root?: unknown) => unknown) {
  return scanRoots(scanState, env, visit);
}
function findAllRootFibers(bounds?: ScanBounds) {
  const found: FiberRoot[] = [];
  scanRoots(
    scanState,
    env,
    (fiber, rendererId, root) => {
      found.push({ rendererId, fiber, root });
      return null;
    },
    bounds,
  );
  return found;
}
function extractFiberFromInstance(instance: unknown) {
  return fiberOfInstance(instance);
}

__rt = {
  qaData,
  descriptorValue,
  QA_POINTER_EVENTS,
  qaStyleFact,
  qaDrawFacts,
  qaFade,
  qaHostType,
  imageSourcePlaceholderFacts,
  HOST_KIND_LOOKUP,
  isHostFiber,
  MAX_RENDERER_IDS,
  EARLY_EXIT_EMPTY_STREAK,
  scanState,
  rootScanCoverage,
  findActiveRenderer,
  forEachRootFiber,
  findAllRootFibers,
  extractFiberFromInstance,
  evidenceJson,
  hostKind,
};
