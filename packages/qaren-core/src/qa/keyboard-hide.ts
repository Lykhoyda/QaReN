import { ledger } from './fixture/send-ledger.js';
import { isAbort } from '../domain/cancellation.js';
import { InputPrivacyRefusal } from './inputs.js';
import {
  HIDE_CONTEXT_CHANGED,
  HIDE_MESSAGES,
  HIDE_POLL_MS,
  HIDE_SETTLE_MS,
  HideEvidence,
  HideStop,
  KEYBOARD_HIDE_UNAVAILABLE,
  KEYBOARD_PLATFORM_UNSUPPORTED,
  hideReadFailure,
  type HideAdmission,
  type HideRead,
  type BlurOutcome,
  type HideRoute,
  type ImeState,
  type NativeOutcome,
} from '../domain/keyboard-hide.js';
import type { QaDispatchContext, UncertainReason } from '../domain/qa-dispatch.js';
import { appAlertProven, hideOverlayClear, hideWindowId } from './capture.js';
import { type Screen, isKeyboardElement } from './screen.js';
import { type ObservationTiming, observationUsable } from './timing.js';

// Authored "Hide the keyboard": one line, at most one possible action, and a pass only on
// independent same-app proof that the keyboard is absent.

export interface HideObservation {
  screen: Screen;
  timing: ObservationTiming;
  id: number;
}

export interface BlurRequest<A> {
  authority: A;
  generation: number;
  context: QaDispatchContext;
  evidence: HideEvidence;
  budgetMs: number;
  // The final nonmutating admission sequence; it resolves only when every check held.
  preSend(): Promise<void>;
}

export interface NativeRequest<A> {
  authority: A;
  context: QaDispatchContext;
  evidence: HideEvidence;
  budgetMs: number;
  preSend(): Promise<void>;
}

export interface KeyboardHideAdapter<A = unknown> {
  admit(budgetMs: number): Promise<HideAdmission<A>>;
  // The process to compare with once the line has noted one.
  appProcess(budgetMs: number, known?: number): Promise<number | undefined>;
  state(authority: A, budgetMs: number, windowId: number): Promise<HideRead>;
  runtimeWorld(screen: Screen): number | undefined;
  blur(request: BlurRequest<A>): Promise<BlurOutcome>;
  native(request: NativeRequest<A>): Promise<NativeOutcome>;
}

export interface HideLinePort<A = unknown> {
  platform?: 'ios' | 'android';
  adapter?: KeyboardHideAdapter<A>;
  now(): number;
  deadline: number;
  assertActive(): void;
  cancelled(): boolean;
  capture(budgetMs: number): Promise<HideObservation>;
  // The walker's one mutate; it owns authorization diagnostics and the shared history.
  mutate(
    observation: HideObservation,
    send: (context: QaDispatchContext) => Promise<void>,
  ): Promise<void>;
  pause(ms: number): Promise<void>;
  // A proven foreign front's typed refusal, read once and only before any possible action.
  foreignFront(): Promise<{ code: string; message: string } | undefined>;
  // The walk's fixed development-overlay refusal text for this point in the run.
  devOverlayMessage: string;
}

export type HideLineResult =
  | { kind: 'pass'; already: boolean; screenChanged: boolean; route?: HideRoute }
  | { kind: 'refused'; code: string; message: string; captureError?: Error }
  | {
      kind: 'uncertain';
      reason: UncertainReason;
      route: HideRoute;
      processChanged?: true;
      captureError?: Error;
    };

// Every sample on this line: complete native capture of the admitted app, its own raw overlay
// observation clear, no development error, no React error and no proven app alert.
function sampleVeto(screen: Screen): HideStop | undefined {
  if (screen.captureCoverage?.native !== 'complete')
    return new HideStop(KEYBOARD_HIDE_UNAVAILABLE, 'capture');
  if (screen.front === 'dev-redbox') return new HideStop('DEV_REDBOX_NO_SAFE_DISMISS', 'overlay');
  if (screen.front === 'dialog') return new HideStop(HIDE_CONTEXT_CHANGED, 'front');
  if (
    screen.front !== 'app' ||
    !hideOverlayClear(screen) ||
    screen.devError !== undefined ||
    screen.renderError === true ||
    appAlertProven(screen)
  )
    return new HideStop(KEYBOARD_HIDE_UNAVAILABLE, 'overlay');
  return undefined;
}

const keyboardAbsent = (screen: Screen): boolean =>
  screen.keyboardVisible === false && screen.keyboardFrame === undefined;

// Value-free comparison of the app's own elements, the keyboard's left out; compared in memory only.
function appSignature(screen: Screen): string {
  return JSON.stringify(
    screen.elements
      .filter((element) => !isKeyboardElement(element))
      .map((element) => [element.kind, element.testID ?? '', element.label ?? ''])
      .sort(),
  );
}

interface Paired {
  observation: HideObservation;
  ime: ImeState;
}

export async function runKeyboardHideLine<A>(port: HideLinePort<A>): Promise<HideLineResult> {
  const refused = (code: string, captureError?: Error): HideLineResult => ({
    kind: 'refused',
    code,
    message:
      code === 'DEV_REDBOX_NO_SAFE_DISMISS'
        ? port.devOverlayMessage
        : (HIDE_MESSAGES[code] ?? HIDE_MESSAGES[KEYBOARD_HIDE_UNAVAILABLE]),
    ...(captureError ? { captureError } : {}),
  });
  if (port.platform !== 'android') return refused(KEYBOARD_PLATFORM_UNSUPPORTED);
  const adapter = port.adapter;
  if (!adapter) return refused(KEYBOARD_HIDE_UNAVAILABLE);
  const evidence = new HideEvidence();
  const history = ledger();
  let acknowledgedBlur = false;
  // Run cancellation and the privacy stop keep their own precedence over every Hide outcome.
  const fatal = (error: unknown): boolean =>
    isAbort(error) || port.cancelled() || error instanceof InputPrivacyRefusal;
  const remaining = (until: number): number => {
    const left = Math.floor(Math.min(until, port.deadline) - port.now());
    if (!(left > 0)) throw new HideStop(KEYBOARD_HIDE_UNAVAILABLE, 'deadline');
    return left;
  };
  // Recheck the run, the deadline and the line's authority after every awaited read.
  const settle = (until: number): void => {
    port.assertActive();
    remaining(until);
  };
  let authority: A | undefined;
  let baseline: number | undefined;
  const admit = async (until: number): Promise<A> => {
    let admission: HideAdmission<A>;
    try {
      admission = await adapter.admit(remaining(until));
    } catch (error) {
      if (fatal(error) || error instanceof HideStop) throw error;
      throw new HideStop(KEYBOARD_HIDE_UNAVAILABLE, 'admission');
    }
    settle(until);
    if (!admission.ok) throw new HideStop(admission.code, 'admission');
    if (authority !== undefined && admission.authority !== authority)
      throw new HideStop(HIDE_CONTEXT_CHANGED, 'admission');
    return admission.authority;
  };
  const pid = async (until: number): Promise<number> => {
    let sampled: number | undefined;
    try {
      sampled = await adapter.appProcess(remaining(until), baseline);
    } catch (error) {
      if (fatal(error) || error instanceof HideStop) throw error;
      throw new HideStop(KEYBOARD_HIDE_UNAVAILABLE, 'pid');
    }
    settle(until);
    // The Android adapter returns undefined only after two clean absence samples.
    if (sampled === undefined) throw new HideStop(HIDE_CONTEXT_CHANGED, 'process-changed');
    if (!Number.isSafeInteger(sampled) || sampled <= 0)
      throw new HideStop(HIDE_CONTEXT_CHANGED, 'pid');
    if (baseline !== undefined && sampled !== baseline)
      throw new HideStop(HIDE_CONTEXT_CHANGED, 'process-changed');
    return sampled;
  };
  // One pair: admission, PID A, one complete screen, one fresh focused state read, PID B.
  const bracket = async (until: number): Promise<Paired> => {
    const pinned = await admit(until);
    authority ??= pinned;
    const sampleA = await pid(until);
    baseline ??= sampleA;
    const postSend = evidence.possible !== undefined;
    history?.mark('hide-guard', { postSend, acknowledgedBlur, until });
    if (acknowledgedBlur && evidence.possible === 'runtime-blur')
      history?.reads.completed('after-blur');
    let observation: HideObservation;
    try {
      observation = await port.capture(remaining(until));
    } catch (error) {
      if (fatal(error) || error instanceof HideStop) throw error;
      // A read cut short by the line's own deadline is the deadline, not an unreadable screen.
      remaining(until);
      throw new HideStop(KEYBOARD_HIDE_UNAVAILABLE, 'capture', error as Error);
    }
    settle(until);
    const veto = sampleVeto(observation.screen);
    if (veto) throw veto;
    const windowId = hideWindowId(observation.screen);
    if (windowId === undefined) throw new HideStop(KEYBOARD_HIDE_UNAVAILABLE, 'capture');
    let read: HideRead;
    try {
      read = await adapter.state(pinned, remaining(until), windowId);
    } catch (error) {
      if (fatal(error) || error instanceof HideStop) throw error;
      read = hideReadFailure(KEYBOARD_HIDE_UNAVAILABLE);
    }
    settle(until);
    if (read.kind === 'failure') throw new HideStop(read.code, 'state');
    await pid(until);
    settle(until);
    // A pair proves nothing once its screen read is older than the evidence window.
    if (!observationUsable(observation.timing, port.now(), port.deadline))
      throw new HideStop(KEYBOARD_HIDE_UNAVAILABLE, 'stale');
    history?.mark('hide-pair', { postSend, ime: read.ime, observation: observation.id });
    return { observation, ime: read.ime };
  };
  const preActionStop = async (stop: HideStop): Promise<HideLineResult> => {
    evidence.refuse(stop.code);
    if (stop.cause === 'front' && !port.cancelled()) {
      const front = await port.foreignFront();
      if (front) return { kind: 'refused', code: front.code, message: front.message };
    }
    return refused(stop.code, stop.captureError);
  };

  let initial: Paired;
  try {
    initial = await bracket(port.deadline);
  } catch (error) {
    if (!(error instanceof HideStop)) throw error;
    return preActionStop(error);
  }
  const { screen } = initial.observation;
  if (initial.ime === 'absent' && keyboardAbsent(screen)) {
    evidence.markAlreadyAbsent();
    try {
      const confirm = await bracket(port.deadline);
      if (confirm.ime !== 'absent' || !keyboardAbsent(confirm.observation.screen))
        throw new HideStop(KEYBOARD_HIDE_UNAVAILABLE, 'contradiction');
    } catch (error) {
      if (!(error instanceof HideStop)) throw error;
      return refused(error.code, error.captureError);
    }
    return { kind: 'pass', already: true, screenChanged: false };
  }
  if (initial.ime !== 'shown' || screen.keyboardVisible !== true)
    return preActionStop(new HideStop(KEYBOARD_HIDE_UNAVAILABLE, 'contradiction'));
  evidence.markShown();

  // The final pre-send pair of either route; its stop is latched so no wrapper can erase it.
  let latched: HideStop | undefined;
  const preSend = (expectedWorld?: number) => async (): Promise<void> => {
    try {
      const pair = await bracket(port.deadline);
      if (pair.ime !== 'shown' || pair.observation.screen.keyboardVisible !== true)
        throw new HideStop(KEYBOARD_HIDE_UNAVAILABLE, 'contradiction');
      if (
        expectedWorld !== undefined &&
        adapter.runtimeWorld(pair.observation.screen) !== expectedWorld
      )
        throw new HideStop(KEYBOARD_HIDE_UNAVAILABLE, 'world');
    } catch (error) {
      if (error instanceof HideStop) latched ??= error;
      throw error;
    }
  };

  let sendError: unknown;
  try {
    await port.mutate(initial.observation, async (context) => {
      const generation = adapter.runtimeWorld(screen);
      if (generation !== undefined) {
        const blur = await adapter.blur({
          authority: authority as A,
          generation,
          context,
          evidence,
          budgetMs: remaining(port.deadline),
          preSend: preSend(generation),
        });
        acknowledgedBlur = blur === 'acknowledged';
        history?.mark('blur', {
          acknowledged: acknowledgedBlur,
          retired: blur === 'completed-false',
        });
        // Only a normally completed, current, literal false lets the native route follow.
        if (blur !== 'completed-false' || !evidence.nativeFallbackOpen) return;
      }
      if (!evidence.nativeFallbackOpen) return;
      const native = await adapter.native({
        authority: authority as A,
        context,
        evidence,
        budgetMs: remaining(port.deadline),
        preSend: preSend(),
      });
      if (typeof native === 'object')
        latched ??= new HideStop(
          native.refusedBeforeAct,
          native.refusedBeforeAct === HIDE_CONTEXT_CHANGED ? 'front' : 'route',
        );
    });
  } catch (error) {
    if (fatal(error)) throw error;
    sendError = error;
  }

  const route = evidence.possible;
  if (!route) {
    const code =
      latched?.code ?? (sendError instanceof HideStop ? sendError.code : KEYBOARD_HIDE_UNAVAILABLE);
    if (
      latched?.cause === 'front' ||
      (sendError instanceof HideStop && sendError.cause === 'front')
    )
      return preActionStop(latched ?? (sendError as HideStop));
    evidence.refuse(code);
    return refused(code, latched?.captureError);
  }

  // Independent observation only: no resend, no other route.
  const until = Math.min(port.now() + HIDE_SETTLE_MS, port.deadline);
  history?.deadline('hide-settle', until, { route });
  const changed = appSignature(screen);
  let lastIme: ImeState | undefined;
  for (;;) {
    let pair: Paired;
    try {
      pair = await bracket(until);
    } catch (error) {
      if (!(error instanceof HideStop)) throw error;
      if (error.cause === 'deadline')
        return {
          kind: 'uncertain',
          reason: lastIme === 'shown' ? 'keyboard-visible' : 'deadline-expired',
          route,
        };
      if (error.cause === 'overlay' || error.cause === 'contradiction' || error.cause === 'stale') {
        lastIme = undefined;
        if (!(await pauseWithin(port, until)))
          return { kind: 'uncertain', reason: 'deadline-expired', route };
        continue;
      }
      return {
        kind: 'uncertain',
        reason: 'context-unverified',
        route,
        ...(error.cause === 'process-changed' ? { processChanged: true } : {}),
        ...(error.captureError ? { captureError: error.captureError } : {}),
      };
    }
    lastIme = pair.ime;
    if (pair.ime === 'absent' && keyboardAbsent(pair.observation.screen))
      return {
        kind: 'pass',
        already: false,
        screenChanged: appSignature(pair.observation.screen) !== changed,
        route,
      };
    if (!(await pauseWithin(port, until)))
      return {
        kind: 'uncertain',
        reason: pair.ime === 'shown' ? 'keyboard-visible' : 'deadline-expired',
        route,
      };
  }
}

async function pauseWithin(port: HideLinePort<unknown>, until: number): Promise<boolean> {
  const left = Math.min(until, port.deadline) - port.now();
  if (!(left > HIDE_POLL_MS)) return false;
  await port.pause(HIDE_POLL_MS);
  port.assertActive();
  return true;
}
