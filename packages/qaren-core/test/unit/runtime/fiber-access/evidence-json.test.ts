import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evidenceJson } from '../../../../dist/runtime/fiber-access/evidence-json.js';
import { baseScan } from './base-implementation.ts';

// The move of evidenceJson to a typed module keeps the capture's 999,999 limit and both replies word for word.
test('R2: evidence passes whole at the limit and answers its length one character over it', () => {
  // Two characters of the JSON are the quotes.
  const atLimit = 'x'.repeat(999_997);
  assert.equal(evidenceJson(atLimit), `"${atLimit}"`);
  assert.equal(evidenceJson(atLimit + 'x'), '{"__agent_truncated":true,"originalLength":1000000}');
});

test('R2: a value that cannot be serialised answers the failure reply', () => {
  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;
  for (const value of [cycle, { big: 1n }]) {
    assert.equal(evidenceJson(value), '{"__agent_error":"Serialization failed"}');
    assert.equal(evidenceJson(value), baseScan().evidenceJson(value));
  }
});
