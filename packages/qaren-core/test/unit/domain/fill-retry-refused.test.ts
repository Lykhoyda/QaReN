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

test('fillRetryRefused refuses exactly the iOS no-mutation Fill that lost its binding or was moved', () => {
  let refused = 0;
  for (const kind of ['fill', 'press', 'back', 'dialog', 'scroll'])
    for (const platform of ['ios', 'android', undefined])
      for (const mutation of ['none', 'observed', 'possible', undefined] as const)
        for (const bindingLost of [...LOST, undefined])
          for (const code of CODES) {
            const expected =
              kind === 'fill' &&
              platform === 'ios' &&
              mutation === 'none' &&
              (bindingLost !== undefined || code === 'TARGET_MOVED_BEFORE_DISPATCH');
            if (expected) refused++;
            assert.equal(
              fillRetryRefused({ kind, platform, mutation, bindingLost, code }),
              expected,
              JSON.stringify({ kind, platform, mutation, bindingLost, code }),
            );
          }
  // Four classes times five codes, plus the unclassified moved code.
  assert.equal(refused, 4 * 5 + 1);
});
