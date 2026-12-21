import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  updateRefMapFromFlat,
  getCachedMetadata,
  clearRefMap,
} from '../../dist/fast-runner-ref-map.js';

const initialNodes = [
  {
    ref: '@e0',
    type: 'Application',
    rect: { x: 0, y: 0, width: 393, height: 852 },
  },
  {
    ref: '@e1',
    type: 'Button',
    identifier: 'task-mark-all-done',
    label: 'Mark all done',
    rect: { x: 16, y: 200, width: 361, height: 44 },
    hittable: true,
  },
  {
    ref: '@e2',
    type: 'StaticText',
    label: 'Tasks',
    rect: { x: 16, y: 60, width: 100, height: 30 },
  },
];

test('updateRefMapFromFlat: stores metadata per ref', () => {
  clearRefMap();
  updateRefMapFromFlat(initialNodes);
  assert.deepEqual(getCachedMetadata('@e1'), {
    type: 'Button',
    identifier: 'task-mark-all-done',
    label: 'Mark all done',
  });
  // Bare ref form (no @) also resolves
  assert.deepEqual(getCachedMetadata('e2'), {
    type: 'StaticText',
    label: 'Tasks',
  });
  // Unknown ref returns null
  assert.equal(getCachedMetadata('@e99'), null);
});
