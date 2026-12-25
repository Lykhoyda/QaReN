import { cleanTimingEvent } from './timing.js';
import type { AdmissionRefusalFacts } from './admission.js';
import type { AppEnd } from './ios-app-watch.js';

// The one restart after the app's process ended, recorded only once the app runs again. `session-open`: opening the
// session started it; `outside`: something other than QaReN did.
export const ATTACH_RESTARTS = ['relaunch', 'session-open', 'outside'] as const;
export type AttachRestart = AppEnd & { by: (typeof ATTACH_RESTARTS)[number] };

export type AdmissionFacts = Omit<
  AdmissionRefusalFacts,
  'inference' | 'warmMs' | 'warmAttempts' | 'attachRestart'
>;

// The refusal's own field beside its admission facts, read from an error's untyped metadata.
export function attachRestartOf(meta: unknown): AttachRestart | undefined {
  const restart = (meta as { attachRestart?: Partial<AttachRestart> } | undefined)?.attachRestart;
  if (!restart || !Number.isSafeInteger(restart.endedAtMs)) return undefined;
  const by = ATTACH_RESTARTS.find((word) => word === restart.by);
  return by && { endedAtMs: restart.endedAtMs!, by };
}
const REQUIRED = [
  'attempt',
  'lastStarted',
  'lastCompleted',
  'inner',
  'relaunches',
  'relaunchFailed',
  'liveness',
  'elapsedMs',
  'remainingMs',
  'budgetMs',
] as const;
const NUMBERS = [
  'attempt',
  'relaunches',
  'elapsedMs',
  'remainingMs',
  'budgetMs',
  'attachBudgetMs',
  'walkBudgetMs',
  'targetsTotal',
  'devTrue',
  'devFalse',
  'devUndefined',
  'devUnknown',
  'foreignPages',
  'sameNameDevices',
] as const;
const COUNTS = ['targetsTotal', 'devTrue', 'devFalse', 'devUndefined', 'devUnknown'] as const;

export function cleanAdmissionFacts(value: unknown): AdmissionFacts | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const clean = cleanTimingEvent({
    ...value,
    stage: 'admission',
    edge: 'point',
    outcome: 'failed',
    at: 0,
  });
  if (!clean || REQUIRED.some((key) => clean[key] === undefined)) return undefined;
  if (NUMBERS.some((key) => clean[key] !== undefined && !Number.isSafeInteger(clean[key])))
    return undefined;
  if (
    COUNTS.some((key) => clean[key] !== undefined) &&
    (COUNTS.some((key) => clean[key] === undefined) ||
      clean.targetsTotal !==
        clean.devTrue! + clean.devFalse! + clean.devUndefined! + clean.devUnknown!)
  )
    return undefined;
  const keys = [...REQUIRED, ...NUMBERS, 'relaunchBlocked', 'bundleRequest', 'bundleBuilt'];
  return Object.fromEntries(
    keys
      .filter((key) => clean[key as keyof typeof clean] !== undefined)
      .map((key) => [key, clean[key as keyof typeof clean]]),
  ) as AdmissionFacts;
}
