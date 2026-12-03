import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { decodePng } from '../../../dist/qa/tap-pixels.js';
import { parsePlan } from '../../../dist/qa/plan.js';
import { join } from '../../../dist/qa/screen.js';
import type { NativeNode, Screen } from '../../../dist/qa/screen.js';
import { walkBlock } from '../../../dist/qa/walker.js';
import type { WalkerDeps } from '../../../dist/qa/walker.js';

const png = readFileSync(new URL('../../fixtures/tap-pixels/toggle1-before.png', import.meta.url));

function screen(presses: number): Screen {
  const image = decodePng(png)!;
  const size = { width: image.width / 18, height: image.height / 9 };
  const nodes: NativeNode[] = ['first', 'second'].map((id, index) => ({
    ref: `@${id}`,
    index,
    type: 'Button',
    label: id[0].toUpperCase() + id.slice(1),
    identifier: id,
    hittable: true,
    rect: { x: index * size.width, y: 0, ...size },
  }));
  const joined = join(nodes, []);
  return {
    ...joined,
    visibleText: [...joined.visibleText, ...(presses ? [`Pressed ${presses}`] : [])],
    front: 'app',
    pointScale: 3,
    coverage: { native: 'complete', react: 'complete' },
  };
}

test('two pixel-eligible quoted Taps in a row take six screen captures', async () => {
  const calls: string[] = [];
  let presses = 0;
  let clock = 0;
  const deps: WalkerDeps = {
    async captureScreen() {
      calls.push('capture');
      return screen(presses);
    },
    async press(ref) {
      calls.push(`press ${ref}`);
      presses += 1;
      return { ok: true, proven: false };
    },
    async fill() {
      return { ok: true, proven: true };
    },
    async scroll() {
      return { ok: true, proven: false };
    },
    async back() {
      return { ok: true, proven: false };
    },
    async dialog() {
      return { ok: true, proven: true };
    },
    async screenshot(name) {
      calls.push('ledger shot');
      return name;
    },
    async comparisonScreenshot() {
      calls.push('pixel shot');
      return png;
    },
    now: () => (clock += 10),
    async sleep(ms) {
      calls.push(`sleep ${ms}`);
      clock += ms;
    },
    row: () => undefined,
  };
  const outcome = await walkBlock(parsePlan('1. Tap "first"\n2. Tap "second"\n').blocks![0], deps);
  assert.equal(outcome.block.outcome, 'pass', JSON.stringify(outcome));
  assert.deepEqual(calls, [
    'capture',
    'pixel shot',
    'capture',
    'press @first',
    'capture',
    'ledger shot',
    'capture',
    'pixel shot',
    'capture',
    'press @second',
    'capture',
    'ledger shot',
  ]);
});
