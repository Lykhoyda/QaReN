import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyExecError } from '../../dist/domain/maestro-step-parser.js';

test('classifyExecError: timeout (killed, no code) → timedOut, not truncated', () => {
  assert.deepEqual(classifyExecError({ killed: true, signal: 'SIGTERM', code: null }), {
    timedOut: true,
    outputTruncated: false,
  });
});

test('classifyExecError: maxBuffer overflow → truncated, not timedOut', () => {
  assert.deepEqual(classifyExecError({ killed: true, code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }), {
    timedOut: false,
    outputTruncated: true,
  });
});

test('classifyExecError: normal non-zero exit → neither; null safe', () => {
  assert.deepEqual(classifyExecError({ killed: false, code: 1 }), {
    timedOut: false,
    outputTruncated: false,
  });
  assert.deepEqual(classifyExecError(null), { timedOut: false, outputTruncated: false });
});
