import '../helpers/private-tmp.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  collectDirectRunnerEvidence,
  disposeRunnerReportDir,
} from '../../dist/domain/maestro-runner-report.js';

const EXACT = '5C10B45B-2065-458B-B885-0F83F49747C8';

test('structured report identity survives scalar and alternate device key spellings', () => {
  const shapes = [
    { device: EXACT },
    { device: { udid: EXACT } },
    { device: { deviceId: EXACT } },
    { flows: [{ device: { serial: EXACT } }] },
    { udid: EXACT },
    { id: 'run-42', flows: [{ id: 'flow-1', deviceId: EXACT }] },
    { device: { id: 'iPhone-16-Pro', udid: EXACT } },
    { device: { id: 'iPhone16,1', deviceId: EXACT, name: 'iPhone 17 Pro' } },
    { flows: [{ device: { id: 'Pixel_9_API_35', serial: EXACT } }] },
    // `id` is the last resort across the WHOLE report: a model name beside an
    // authoritative udid in a sibling object must not split into two devices.
    { device: { id: 'iPhone-16-Pro' }, udid: EXACT },
    { device: { id: 'iPhone-16-Pro' }, flows: [{ device: { udid: EXACT } }] },
  ];
  for (const shape of shapes) {
    const dir = mkdtempSync(join(tmpdir(), 'gh-588-report-shape-'));
    try {
      writeFileSync(join(dir, 'report.json'), JSON.stringify(shape), 'utf8');
      assert.deepEqual(
        collectDirectRunnerEvidence(dir, '').reportDeviceIds,
        [EXACT],
        `report shape ${JSON.stringify(shape)} must yield exactly the executing device`,
      );
    } finally {
      disposeRunnerReportDir(dir);
      assert.equal(existsSync(dir), false);
    }
  }
});
