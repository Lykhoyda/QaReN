import { cleanProvenanceReadDiagnostic } from './label-provenance.js';
import {
  NATIVE_CODES,
  PRESS_DISPOSITIONS,
  PRESS_RETRY_REASONS,
  REFUSAL_STAGES,
  type PressDisposition,
} from '../domain/qa-dispatch.js';
import { PRESS_RETRY_READS } from './press-retry.js';
import { cleanTimingEvent } from './timing.js';
import {
  MEDIA_KINDS,
  MEDIA_SOURCES,
  WITHHOLD_CAUSES,
  PRIVATE_INPUT_CAUSES,
  type PrivateInputCause,
  type MediaLatch,
} from './privacy.js';
import { isRecord } from './questions.js';
import { cleanTargetMiss } from './target-miss.js';
import { INTERRUPTION_VETOES, type InterruptionDiagnostic } from './recover.js';

const PRESS_RETRY_OUTCOMES = [
  ...PRESS_RETRY_REASONS,
  'passed-late',
  'dialog-interrupted',
  'capture-refused',
  'process-ended',
  'render-error',
] as const;
type PressRetryOutcome = (typeof PRESS_RETRY_OUTCOMES)[number];

export interface PressRetryDiagnostic {
  kind: 'press-retry';
  line: number;
  operationId: number;
  outcome: PressRetryOutcome;
  readsStarted: number;
  readsAdmitted: number;
  proofReads: number;
  screenChanged: boolean;
  targetChanged: boolean;
  initialUnchanged: boolean;
  initialDialog: boolean;
  readOverran: boolean;
  confirmingRead: boolean;
  firstDisposition: PressDisposition;
  networkIdle: 'unknown';
}

function cleanPressRetry(value: Record<string, unknown>): Record<string, unknown> | undefined {
  const { line, operationId, readsStarted, readsAdmitted, proofReads } = value;
  if (
    Object.keys(value).length !== 15 ||
    typeof line !== 'number' ||
    !Number.isSafeInteger(line) ||
    line <= 0 ||
    typeof operationId !== 'number' ||
    !Number.isSafeInteger(operationId) ||
    operationId <= 0 ||
    typeof readsStarted !== 'number' ||
    !Number.isSafeInteger(readsStarted) ||
    readsStarted < 0 ||
    readsStarted > PRESS_RETRY_READS + (value.confirmingRead === true ? 1 : 0) ||
    typeof readsAdmitted !== 'number' ||
    !Number.isSafeInteger(readsAdmitted) ||
    readsAdmitted < 0 ||
    readsAdmitted > readsStarted ||
    typeof proofReads !== 'number' ||
    !Number.isSafeInteger(proofReads) ||
    proofReads < 0 ||
    proofReads > 2 ||
    proofReads > readsAdmitted ||
    (value.outcome === 'passed-late' && proofReads !== 2) ||
    !PRESS_RETRY_OUTCOMES.includes(value.outcome as never) ||
    !PRESS_DISPOSITIONS.includes(value.firstDisposition as never) ||
    value.networkIdle !== 'unknown' ||
    ![
      'screenChanged',
      'targetChanged',
      'initialUnchanged',
      'initialDialog',
      'readOverran',
      'confirmingRead',
    ].every((key) => typeof value[key] === 'boolean')
  )
    return;
  const clean = {
    kind: 'press-retry',
    line,
    operationId,
    readsStarted,
    readsAdmitted,
    proofReads,
    outcome: value.outcome,
    screenChanged: value.screenChanged,
    targetChanged: value.targetChanged,
    initialUnchanged: value.initialUnchanged,
    initialDialog: value.initialDialog,
    readOverran: value.readOverran,
    confirmingRead: value.confirmingRead,
    firstDisposition: value.firstDisposition,
    networkIdle: 'unknown',
  };
  return Object.keys(clean).every((key) => Object.hasOwn(value, key)) ? clean : undefined;
}

export interface FillPrivacyDiagnostic {
  kind: 'fill-privacy';
  line: number;
  cause: PrivateInputCause;
  privateValue: boolean;
}

export interface MediaWithheldDiagnostic {
  kind: 'media-withheld';
  scope: 'screenshots' | 'video';
  cause: MediaLatch;
  line: number;
}

export interface InterruptionRejectedDiagnostic {
  kind: 'interruption-rejected';
  line: number;
  veto: InterruptionDiagnostic['veto'];
  targetIndex?: number;
  exactDeclineCount: number;
}

export type BlockOutcome = 'pass' | 'fail' | 'refused';
export interface BlockOutcomeDiagnostic {
  kind: 'block-outcome';
  line: number;
  outcome: BlockOutcome;
}

export const DISPATCH_ACTIONS = [
  'press',
  'fill',
  'type',
  'scroll',
  'back',
  'dialog',
  'dismiss-keyboard',
  'blur',
  'keyboard-hide',
  'draw',
  'open-link',
] as const;
export const DISPATCH_RESULT_CODES = [
  'KEYBOARD_DISMISS_FAILED',
  'FOCUS_TARGET_OCCLUDED',
  'OUTSIDE_APP_WINDOW',
  'NO_TEXT_INPUT_TARGET',
  'TEXT_ENTRY_UNVERIFIED',
  'SYSTEM_ALERT_INTERRUPTION',
  'SYSTEM_ALERT_UNREADABLE',
  'RUN_CANCELLED',
  'OTHER',
] as const;

const DISPATCH_CODES = [
  'ACCEPTED',
  'COMPLETED',
  'EVIDENCE_EXPIRED',
  'ITEM_DEADLINE_EXCEEDED',
  'ACTION_INTERRUPTED',
  'ACTION_CONTEXT_CHANGED',
  'RUN_CANCELLED',
  'ACTION_OUTCOME_UNCERTAIN',
  'TARGET_MOVED_BEFORE_DISPATCH',
  'CENTRE_COVERED',
  'SCREEN_EVIDENCE_INCOMPLETE',
  'MOCK_SCENARIO_LOST',
];

export function routeWalkDiagnostic(
  event: import('./walker.js').WalkerTimingDiagnostic,
  privateInputs: boolean,
  diagnostic: (payload: unknown) => void,
  log: (message: string) => void,
): void {
  if (
    privateInputs ||
    (event.stage === 'decision' &&
      event.code === 'CENTRE_COVERED' &&
      event.clearanceDiagnostic?.predicate)
  ) {
    diagnostic({ kind: 'timing', ...event });
  } else {
    log(`timing ${JSON.stringify(event)}`);
  }
}

export function cleanDiagnostic(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined;
  if (value.kind === 'mock-phase') {
    const { kind, phase, reloaded } = value;
    if (phase === 'overlay-settled' && typeof reloaded === 'boolean')
      return { kind, phase, reloaded };
    return phase === 'marker-confirmed' || phase === 'admitted' ? { kind, phase } : undefined;
  }
  if (value.kind === 'label-provenance') {
    const event = cleanProvenanceReadDiagnostic(value);
    if (
      value.resolvedBy !== undefined &&
      !(value.resolvedBy === 'containment' && event?.outcome === 'deadline-clean') &&
      !(
        value.resolvedBy === 'aggregate-visibility' &&
        event?.outcome === 'unavailable' &&
        event.requested === false
      )
    )
      return undefined;
    return event && Number.isSafeInteger(value.line) && (value.line as number) > 0
      ? {
          kind: 'label-provenance',
          line: value.line,
          ...event,
          ...(value.resolvedBy !== undefined ? { resolvedBy: value.resolvedBy } : {}),
        }
      : undefined;
  }
  if (value.kind === 'press-retry') return cleanPressRetry(value);
  if (value.kind === 'target-miss') return cleanTargetMiss(value);
  const number = (key: string): boolean =>
    typeof value[key] === 'number' &&
    Number.isFinite(value[key]) &&
    value[key] >= 0 &&
    value[key] <= Number.MAX_SAFE_INTEGER;
  if (value.kind === 'fill-privacy') {
    if (
      !number('line') ||
      !Number.isSafeInteger(value.line) ||
      value.line === 0 ||
      !PRIVATE_INPUT_CAUSES.includes(value.cause as never) ||
      typeof value.privateValue !== 'boolean'
    )
      return undefined;
    return {
      kind: value.kind,
      line: value.line,
      cause: value.cause,
      privateValue: value.privateValue,
    };
  }
  if (value.kind === 'interruption-rejected') {
    const index = (key: string): boolean => number(key) && Number.isSafeInteger(value[key]);
    if (
      !INTERRUPTION_VETOES.includes(value.veto as never) ||
      !index('line') ||
      value.line === 0 ||
      !index('exactDeclineCount') ||
      (value.targetIndex !== undefined && !index('targetIndex'))
    )
      return undefined;
    return {
      kind: value.kind,
      line: value.line,
      veto: value.veto,
      ...(value.targetIndex !== undefined ? { targetIndex: value.targetIndex } : {}),
      exactDeclineCount: value.exactDeclineCount,
    };
  }
  if (value.kind === 'media-withheld') {
    const cause = value.cause;
    if (
      !['screenshots', 'video'].includes(value.scope as string) ||
      !number('line') ||
      !Number.isSafeInteger(value.line) ||
      !isRecord(cause) ||
      !WITHHOLD_CAUSES.includes(cause.reason as never) ||
      (cause.kind !== undefined &&
        (cause.reason !== 'generic-value' || !MEDIA_KINDS.includes(cause.kind as never))) ||
      (cause.source !== undefined &&
        ((cause.source === 'listed-text') !== (cause.reason === 'listed-private') ||
          !['echo', 'listed-private'].includes(cause.reason as string) ||
          !MEDIA_SOURCES.includes(cause.source as never)))
    )
      return undefined;
    return {
      kind: value.kind,
      scope: value.scope,
      line: value.line,
      cause: {
        reason: cause.reason,
        ...(cause.kind !== undefined ? { kind: cause.kind } : {}),
        ...(cause.source !== undefined ? { source: cause.source } : {}),
      },
    };
  }
  if (value.kind === 'metric' || MEDIA_KINDS.some((kind) => kind === value.kind)) {
    const event = cleanTimingEvent(value);
    return event ? { kind: 'metric', ...event } : undefined;
  }
  if (value.kind === 'block-outcome' || value.kind === 'login-outcome') {
    if (!['pass', 'fail', 'refused'].includes(value.outcome as string)) return undefined;
    if (value.kind === 'block-outcome' && (!number('line') || value.line === 0)) return undefined;
    return {
      kind: value.kind,
      outcome: value.outcome,
      ...(value.kind === 'block-outcome' ? { line: value.line } : {}),
    };
  }
  if (
    value.kind !== 'timing' ||
    !['decision', 'dispatch'].includes(value.stage as string) ||
    !DISPATCH_CODES.includes(value.code as string)
  )
    return undefined;
  const event: Record<string, unknown> = { kind: 'timing', stage: value.stage, code: value.code };
  for (const key of [
    'line',
    'at',
    'acquisitionMs',
    'observationAgeMs',
    'authorizations',
    'observation',
  ]) {
    if (value[key] === undefined && ['authorizations', 'observation'].includes(key)) continue;
    if (!number(key)) return undefined;
    event[key] = value[key];
  }
  if (value.stage === 'decision' && value.code === 'CENTRE_COVERED') {
    const clearance = value.clearanceDiagnostic;
    const facts = isRecord(clearance) ? clearance.predicate : undefined;
    if (isRecord(facts)) {
      const { branch, keyboardVisible, centreInsideKeyboard, viewportOutside } = facts;
      if (
        ['none', 'viewport', 'keyboard', 'overlay'].some((word) => word === branch) &&
        [keyboardVisible, centreInsideKeyboard, viewportOutside].every(
          (flag) => flag === null || typeof flag === 'boolean',
        )
      )
        Object.assign(event, { branch, keyboardVisible, centreInsideKeyboard, viewportOutside });
    }
  }
  if (DISPATCH_ACTIONS.some((action) => action === value.action)) event.action = value.action;
  if (typeof value.ok === 'boolean') event.ok = value.ok;
  if (DISPATCH_RESULT_CODES.some((code) => code === value.resultCode))
    event.resultCode = value.resultCode;
  if (['none', 'observed', 'possible'].includes(value.nativeMutation as string))
    event.nativeMutation = value.nativeMutation;
  const refusal = isRecord(value.refusalDiagnostic) ? value.refusalDiagnostic : {};
  if (REFUSAL_STAGES.some((stage) => stage === refusal.stage)) event.refusalStage = refusal.stage;
  if (typeof refusal.mutating === 'boolean') event.mutating = refusal.mutating;
  if (NATIVE_CODES.some((code) => code === refusal.nativeCode))
    event.nativeCode = refusal.nativeCode;
  if (['none', 'observed', 'possible'].includes(refusal.nativeMutation as string))
    event.nativeMutation = refusal.nativeMutation;
  return event;
}
