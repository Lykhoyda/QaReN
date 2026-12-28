import { nativeIdentifierCount } from './capture.js';
import type { Target } from './plan.js';
import {
  eligibilityTrace,
  prepareTarget,
  targetNeedsPresence,
  type EligibilityTrace,
  type Resolution,
} from './resolve.js';
import type { Screen } from './screen.js';

export const PRESS_SELECTOR_MISS = 'press-selector-miss';
export const PRESS_SELECTOR_REPORT = 'press-selector-report';

export type PressPass = 'walk' | 'stored' | 'repair';
type Count = 0 | 1 | 'many' | 'unknown';
type Fact = boolean | 'unknown';
type Coverage = 'complete' | 'incomplete' | 'unknown';
export type AuthoredControl =
  | 'selected'
  | 'scroll'
  | 'absent'
  | 'unavailable'
  | 'ambiguous'
  | 'needs-provenance'
  | 'unassessed';

// The first missed Android Tap of one operation in one pass, from the read that decided it. Codes,
// bucketed counts and bits only: no ref, selector, label, value, length, hash, frame or process.
export interface PressSelectorMiss {
  line: number;
  operationId: number;
  observation: number;
  pass: PressPass;
  front: 'app' | 'other';
  presence: boolean;
  held: boolean;
  nativeCoverage: Coverage;
  reactCoverage: Coverage;
  selector: 'id' | 'text' | 'authored';
  sameAuthoredQuote: Fact;
  rawNativeIds: Count;
  joinedNativeIds: Count;
  reactOnlyIds: Count;
  identities: Count;
  actionView: Fact;
  disabled: Fact;
  semanticDisabled: Fact;
  hittable: Fact;
  offscreen: Fact;
  authoredControl: AuthoredControl;
}

// The failure receipt's summary read for the operation and pass that kept a miss.
export interface PressSelectorReport {
  line: number;
  operationId: number;
  pass: PressPass;
  decision: number;
  summary: number;
}

const bucket = (count: number | undefined): Count =>
  count === undefined ? 'unknown' : count === 0 ? 0 : count === 1 ? 1 : 'many';

// The authored quote decided in memory on the stored read; never fetched, never handed to the walker.
function authoredControl(declared: Target, screen: Screen): AuthoredControl {
  const step = { kind: 'press' as const, target: declared };
  if (targetNeedsPresence(step, screen)) return 'needs-provenance';
  const decided = prepareTarget(step, screen);
  if ('ref' in decided) return 'selected';
  if ('scroll' in decided) return 'scroll';
  if (!('refuse' in decided)) return 'unassessed';
  if (decided.refuse === 'TARGET_AMBIGUOUS') return 'ambiguous';
  if (decided.refuse === 'TARGET_NOT_FOUND') return decided.missing ? 'absent' : 'unavailable';
  return 'unassessed';
}

export function pressSelectorMiss(input: {
  line: number;
  operationId: number;
  pass: PressPass;
  read: { id: number; screen: Screen; platformPresence: boolean };
  held: number | undefined;
  target: Target;
  declared?: Target;
  refusal: Resolution;
}): PressSelectorMiss {
  const { read, target, declared } = input;
  const { screen } = read;
  const operand = target.quoted ?? '';
  const ids = screen.elements.filter((element) => element.testID === operand);
  const trace = eligibilityTrace(input.refusal);
  const traced = trace?.screen === screen ? trace : undefined;
  const only = traced?.identities === 1 ? traced.only : undefined;
  const fact = (key: keyof NonNullable<EligibilityTrace['only']>): Fact => only?.[key] ?? 'unknown';
  return {
    line: input.line,
    operationId: input.operationId,
    observation: read.id,
    pass: input.pass,
    front: screen.front === 'app' ? 'app' : 'other',
    presence: read.platformPresence,
    held: input.held === read.id,
    nativeCoverage: screen.captureCoverage?.native ?? screen.coverage?.native ?? 'unknown',
    reactCoverage: screen.captureCoverage?.react ?? screen.coverage?.react ?? 'unknown',
    selector: target.exact === 'id' ? 'id' : target.exact === 'text' ? 'text' : 'authored',
    sameAuthoredQuote: declared?.quoted === undefined ? 'unknown' : declared.quoted === operand,
    rawNativeIds: bucket(nativeIdentifierCount(screen, operand)),
    joinedNativeIds: bucket(ids.filter((element) => !element.ref.startsWith('react:')).length),
    reactOnlyIds: bucket(ids.filter((element) => element.ref.startsWith('react:')).length),
    identities: bucket(traced?.identities),
    actionView: fact('actionView'),
    disabled: fact('disabled'),
    semanticDisabled: fact('semanticDisabled'),
    hittable: fact('hittable'),
    offscreen: fact('offscreen'),
    authoredControl:
      input.pass === 'stored' && target.exact === 'id' && declared?.quoted !== undefined
        ? authoredControl(declared, screen)
        : 'unassessed',
  };
}
