import type { Front, Kind } from './screen.js';

export type FieldCover = 'none' | 'viewport' | 'keyboard' | 'overlay';
type Coverage = 'complete' | 'incomplete' | 'unknown';

export interface FieldCarrier {
  // wrapper: iOS's one native wrapper standing for a React-only input (wrapperIdentity); its offscreen and
  // cover facts are the wrapper's own and are judged here, so a hidden wrapper reports its gap.
  origin: 'native' | 'react-only' | 'wrapper';
  kind: Kind;
  control: 'yes' | 'no' | 'unknown';
  offscreen: boolean;
  hiddenInPlace: boolean;
  cover: FieldCover;
}

export interface FieldView {
  front: Front;
  native: Coverage;
  react: Coverage;
  carriers: readonly FieldCarrier[];
}

export type FieldPresenceGap =
  | 'front'
  | 'capture'
  | 'ambiguous'
  | 'react-only'
  | 'not-control'
  | 'offscreen'
  | 'under-keyboard'
  | 'covered'
  | 'react-coverage';

export type FieldVerdict =
  | { verdict: 'present'; via?: 'wrapper' }
  | { verdict: 'absent' }
  | { verdict: 'unsure'; gap: FieldPresenceGap; kind?: Kind };

export function fieldPresence(view: FieldView): FieldVerdict {
  if (view.front !== 'app') return { verdict: 'unsure', gap: 'front' };
  if (view.native !== 'complete') return { verdict: 'unsure', gap: 'capture' };
  if (view.carriers.length > 1) return { verdict: 'unsure', gap: 'ambiguous' };
  const carrier = view.carriers[0];
  if (!carrier)
    return view.react === 'complete'
      ? { verdict: 'absent' }
      : { verdict: 'unsure', gap: 'react-coverage' };
  if (carrier.origin === 'react-only') return { verdict: 'unsure', gap: 'react-only' };
  if (carrier.control === 'unknown' && view.react !== 'complete')
    return { verdict: 'unsure', gap: 'react-coverage', kind: carrier.kind };
  if (carrier.control !== 'yes')
    return { verdict: 'unsure', gap: 'not-control', kind: carrier.kind };
  if (carrier.hiddenInPlace) return { verdict: 'present' };
  if (carrier.offscreen || carrier.cover === 'viewport')
    return { verdict: 'unsure', gap: 'offscreen' };
  if (carrier.cover === 'keyboard') return { verdict: 'unsure', gap: 'under-keyboard' };
  if (carrier.cover === 'overlay') return { verdict: 'unsure', gap: 'covered' };
  return carrier.origin === 'wrapper'
    ? { verdict: 'present', via: 'wrapper' }
    : { verdict: 'present' };
}
