// Interim rule for the moved iOS Fill: only an iOS Fill that typed nothing and lost its bound
// input, or carries the moved code, is refused instead of sent again.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fillRetryRefused } from '../../../dist/domain/qa-dispatch.js';

const LOST = ['moved', 'no-input-at-edge', 'bind-lost', 'dispatch-context'] as const;
const CODES = [
  'TARGET_MOVED_BEFORE_DISPATCH',
  'NO_TEXT_INPUT_TARGET',
  'LIVE_HIT_UNPROVEN',
  'ACTION_OUTCOME_UNCERTAIN',
  undefined,
] as const;

// Written out by hand from the rule, not derived from it: every class with every code, and the
// moved code with no class. Each is an iOS Fill whose mutation is 'none'.
const REFUSED = [
  'moved/TARGET_MOVED_BEFORE_DISPATCH',
  'moved/NO_TEXT_INPUT_TARGET',
  'moved/LIVE_HIT_UNPROVEN',
  'moved/ACTION_OUTCOME_UNCERTAIN',
  'moved/-',
  'no-input-at-edge/TARGET_MOVED_BEFORE_DISPATCH',
  'no-input-at-edge/NO_TEXT_INPUT_TARGET',
  'no-input-at-edge/LIVE_HIT_UNPROVEN',
  'no-input-at-edge/ACTION_OUTCOME_UNCERTAIN',
  'no-input-at-edge/-',
  'bind-lost/TARGET_MOVED_BEFORE_DISPATCH',
  'bind-lost/NO_TEXT_INPUT_TARGET',
  'bind-lost/LIVE_HIT_UNPROVEN',
  'bind-lost/ACTION_OUTCOME_UNCERTAIN',
  'bind-lost/-',
  'dispatch-context/TARGET_MOVED_BEFORE_DISPATCH',
  'dispatch-context/NO_TEXT_INPUT_TARGET',
  'dispatch-context/LIVE_HIT_UNPROVEN',
  'dispatch-context/ACTION_OUTCOME_UNCERTAIN',
  'dispatch-context/-',
  '-/TARGET_MOVED_BEFORE_DISPATCH',
].map((tuple) => `fill/ios/none/${tuple}`);

test('fillRetryRefused refuses exactly the iOS no-mutation Fill that lost its binding or was moved', () => {
  const observed: string[] = [];
  for (const kind of ['fill', 'press', 'back', 'dialog', 'scroll'])
    for (const platform of ['ios', 'android', undefined])
      for (const mutation of ['none', 'observed', 'possible', undefined] as const)
        for (const bindingLost of [...LOST, undefined])
          for (const code of CODES)
            if (fillRetryRefused({ kind, platform, mutation, bindingLost, code }))
              observed.push(
                [kind, platform ?? '-', mutation ?? '-', bindingLost ?? '-', code ?? '-'].join('/'),
              );
  assert.deepEqual(observed.sort(), [...REFUSED].sort());
});
