import { test } from 'node:test';
import assert from 'node:assert/strict';
import { INJECTED_HELPERS } from '../../dist/injected-helpers.js';

test('source guard: full a11y-element predicate present', () => {
  assert.match(INJECTED_HELPERS, /function __isA11yElement\(/);
});
