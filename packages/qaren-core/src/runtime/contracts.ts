// Shapes both the host and the injected program use. Types only: nothing here reaches the program.
export type RootScanReason =
  | 'renderer-error'
  | 'root-enumeration-incomplete'
  | 'renderers-unscanned';

export interface RootScanError {
  rendererId: number;
  phase: 'roots' | 'walk' | 'extra-roots';
  message: string;
}

export interface RootScanCoverage {
  reasons: RootScanReason[];
  registeredRendererIds: number[] | null;
  unscannedRendererIds: number[];
  erroredRendererIds: number[];
  rendererErrors: number;
  extraRootsError: boolean;
  scanFinished: boolean;
  scanErrors: RootScanError[];
}
