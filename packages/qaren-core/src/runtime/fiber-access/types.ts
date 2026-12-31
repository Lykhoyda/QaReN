import type { RootScanError } from '../contracts.js';

// React internals reach the injected program as untrusted app objects: every
// field is unknown until a descriptor-safe read or a type check narrows it.
export interface FiberLike {
  readonly tag?: unknown;
  readonly type?: unknown;
  readonly stateNode?: unknown;
}

export type PropsBag = object;

// The app's React DevTools hook. Its members are app objects, so the scan checks each before it relies on it.
export interface DevtoolsHook {
  readonly renderers?: Map<unknown, unknown>;
  getFiberRoots?(rendererId: number): RootSet | null | undefined;
}

export interface RootSet {
  readonly size: number;
  values(): Iterator<{ readonly current?: unknown } | null | undefined>;
}

export interface FiberRoot {
  rendererId: number;
  fiber: unknown;
  root: unknown;
}

export interface ScanBounds {
  private?: boolean;
  deadline: number;
}

export interface ScanRecord {
  rendererErrors: number;
  erroredRendererIds: number[];
  extraRootsError: boolean;
  visited: Record<number, boolean>;
  finished: boolean;
  errors: RootScanError[];
}

// The record sits behind one object because a scan replaces it: every holder reads the newest one.
export interface ScanCell {
  scan: ScanRecord;
}

// Each call looks its value up again: the app may install or replace the hook and the resolver at any time.
export interface ScanEnv {
  hook(): unknown;
  extraRoots(): unknown;
  now(): number;
}
