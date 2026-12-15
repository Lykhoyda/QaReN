// Authored "Hide the keyboard" domain: closed reads, codes and the line's one evidence record.

export const KEYBOARD_PLATFORM_UNSUPPORTED = 'KEYBOARD_PLATFORM_UNSUPPORTED';
export const KEYBOARD_RUNNER_PAIR_REQUIRED = 'KEYBOARD_RUNNER_PAIR_REQUIRED';
export const KEYBOARD_HIDE_UNAVAILABLE = 'KEYBOARD_HIDE_UNAVAILABLE';
export const HIDE_CONTEXT_CHANGED = 'ACTION_CONTEXT_CHANGED';

// The whole line, from entry to its last independent read.
export const HIDE_LINE_BUDGET_MS = 15_000;
// The independent reads after a possible action.
export const HIDE_SETTLE_MS = 6_000;
export const HIDE_POLL_MS = 500;

export type HideReadFailureCode =
  | typeof KEYBOARD_RUNNER_PAIR_REQUIRED
  | typeof HIDE_CONTEXT_CHANGED
  | typeof KEYBOARD_HIDE_UNAVAILABLE;

export type ImeState = 'absent' | 'shown' | 'unknown';

export type HideRead =
  | { kind: 'state'; ime: ImeState }
  | { kind: 'failure'; code: HideReadFailureCode; mutation: 'none' };

export type HideRoute = 'runtime-blur' | 'native-clear-focus';

export type HideAdmission<A> =
  | { ok: true; authority: A }
  | { ok: false; code: HideReadFailureCode };

export const HIDE_MESSAGES: Record<string, string> = {
  [KEYBOARD_PLATFORM_UNSUPPORTED]: 'Hide the keyboard is not available on iOS; nothing was sent.',
  [KEYBOARD_RUNNER_PAIR_REQUIRED]:
    'Hide the keyboard needs the matching QaReN Android runner apps; nothing was sent.',
  [KEYBOARD_HIDE_UNAVAILABLE]: 'The keyboard could not be hidden safely; nothing was sent.',
  [HIDE_CONTEXT_CHANGED]:
    'The app under test was not proven in front for Hide the keyboard; nothing was sent.',
};

export const HIDE_UNCERTAIN =
  'ACTION_OUTCOME_UNCERTAIN: Hide the keyboard may have acted, and the keyboard was not proven hidden afterwards';

export function hideReadFailure(code: HideReadFailureCode): HideRead {
  return { kind: 'failure', code, mutation: 'none' };
}

type Route = 'noRoute' | 'blurPossible' | 'blurNoOp' | 'nativePossible' | 'nativeNoOp';
type Phase =
  | { at: 'initial' }
  | { at: 'alreadyAbsent' }
  | { at: 'shown'; route: Route }
  | { at: 'refused'; code: string };

export type HideOutcome =
  | { kind: 'pending' }
  | { kind: 'alreadyAbsent' }
  | { kind: 'possible'; route: HideRoute }
  | { kind: 'refused'; code: string; mutation: 'none' };

export class HideTransitionError extends Error {
  constructor(from: string, event: string) {
    super(`keyboard hide evidence cannot take ${event} from ${from}`);
    this.name = 'HideTransitionError';
  }
}

// One line's closed lifecycle, separate from the shared dispatch history. Only a send opens a route,
// only a coherent negative retires one, and nothing revives a retired route.
export class HideEvidence {
  private phase: Phase = { at: 'initial' };
  private sends = 0;

  private describe(): string {
    return this.phase.at === 'shown' ? `shown(${this.phase.route})` : this.phase.at;
  }

  private route(event: string, from: readonly Route[], to: Route): void {
    if (this.phase.at !== 'shown' || !from.includes(this.phase.route))
      throw new HideTransitionError(this.describe(), event);
    this.phase = { at: 'shown', route: to };
  }

  get mutatingSends(): number {
    return this.sends;
  }

  markAlreadyAbsent(): void {
    if (this.phase.at !== 'initial') throw new HideTransitionError(this.describe(), 'absent');
    this.phase = { at: 'alreadyAbsent' };
  }

  markShown(): void {
    if (this.phase.at !== 'initial') throw new HideTransitionError(this.describe(), 'shown');
    this.phase = { at: 'shown', route: 'noRoute' };
  }

  // Called synchronously by the CDP transport after its socket send succeeded.
  blurDispatched(): void {
    this.route('blur-sent', ['noRoute'], 'blurPossible');
    this.sends++;
  }

  // Only a validated, pinned typed Boolean false.
  blurRetired(): void {
    this.route('blur-false', ['blurPossible'], 'blurNoOp');
  }

  // Called synchronously at the invocation of the native POST fetcher.
  nativeDispatched(): void {
    this.route('native-posted', ['noRoute', 'blurNoOp'], 'nativePossible');
    this.sends++;
  }

  // Only an authenticated pre-act refusal that states mutation none.
  nativeRetired(): void {
    this.route('native-refused', ['nativePossible'], 'nativeNoOp');
  }

  get nativeFallbackOpen(): boolean {
    return (
      this.phase.at === 'shown' &&
      (this.phase.route === 'noRoute' || this.phase.route === 'blurNoOp')
    );
  }

  get possible(): HideRoute | undefined {
    if (this.phase.at !== 'shown') return undefined;
    if (this.phase.route === 'blurPossible') return 'runtime-blur';
    if (this.phase.route === 'nativePossible') return 'native-clear-focus';
    return undefined;
  }

  refuse(code: string): void {
    if (this.possible) throw new HideTransitionError(this.describe(), 'refuse');
    this.phase = { at: 'refused', code };
  }

  get outcome(): HideOutcome {
    const route = this.possible;
    if (route) return { kind: 'possible', route };
    if (this.phase.at === 'alreadyAbsent') return { kind: 'alreadyAbsent' };
    if (this.phase.at === 'refused')
      return { kind: 'refused', code: this.phase.code, mutation: 'none' };
    return { kind: 'pending' };
  }
}

// A stop decided before any send, carrying its typed code; never a possible action by itself.
export class HideStop extends Error {
  constructor(
    readonly code: string,
    readonly cause:
      | 'admission'
      | 'pid'
      | 'process-changed'
      | 'capture'
      | 'state'
      | 'front'
      | 'overlay'
      | 'deadline'
      | 'contradiction'
      | 'stale'
      | 'route'
      | 'world',
    readonly captureError?: Error,
  ) {
    super(code);
    this.name = 'HideStop';
  }
}

// 'completed-false': the world's final check held after a retired blur; only then may native follow.
export type BlurOutcome = 'acknowledged' | 'completed-false';
export type NativeOutcome =
  | 'acknowledged'
  | 'unresolved'
  // The runner refused with mutation none; its typed code says why.
  | { refusedBeforeAct: HideReadFailureCode };
