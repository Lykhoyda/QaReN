import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withMockWorld } from '../../../dist/domain/mock-world.js';
import { createWriter } from '../../../dist/qa/wire.js';
import { RunInputs, withInputs } from '../../../dist/qa/inputs.js';
import { mockWorld } from './judgment-fixtures.ts';

test('native-reread crosses the diagnostic wire without runtime inputs', () => {
  const lines: string[] = [];
  const writer = createWriter((line) => lines.push(line), 'run');
  const metric = {
    kind: 'metric',
    stage: 'native-reread',
    edge: 'point',
    outcome: 'ok',
    at: 76145,
    line: 9,
    observation: 4,
  };
  withInputs(new RunInputs({}, []), () => writer.diagnostic(metric));
  assert.equal(lines.length, 1);
  assert.deepEqual(JSON.parse(lines[0]), {
    v: 1,
    runId: 'run',
    seq: 2,
    type: 'diagnostic',
    payload: metric,
  });
});

test('ordinary native timing stays off the diagnostic wire without runtime inputs', () => {
  const lines: string[] = [];
  const writer = createWriter((line) => lines.push(line), 'run');
  withInputs(new RunInputs({}, []), () => {
    writer.diagnostic({
      kind: 'metric',
      stage: 'native-total',
      edge: 'point',
      outcome: 'ok',
      at: 10,
    });
  });
  assert.deepEqual(lines, []);
});

for (const stage of ['manifest-probe', 'dev-client-relaunch']) {
  test(`${stage} crosses the diagnostic wire without runtime inputs`, () => {
    const lines: string[] = [];
    const writer = createWriter((line) => lines.push(line), 'run');
    const metric = { kind: 'metric', stage, edge: 'point', outcome: 'ok', at: 10 };
    withInputs(new RunInputs({}, []), () => writer.diagnostic(metric));
    assert.equal(lines.length, 1);
    assert.deepEqual(JSON.parse(lines[0]), {
      v: 1,
      runId: 'run',
      seq: 2,
      type: 'diagnostic',
      payload: metric,
    });
  });
}

for (const stage of ['native-reread', 'native-total', 'manifest-probe', 'dev-client-relaunch']) {
  test(`${stage} crosses the diagnostic wire with runtime inputs`, () => {
    const lines: string[] = [];
    const writer = createWriter((line) => lines.push(line), 'run');
    const metric = { kind: 'metric', stage, edge: 'point', outcome: 'ok', at: 10 };
    withInputs(new RunInputs({ PASSWORD: 'private-value' }, ['PASSWORD']), () =>
      writer.diagnostic(metric),
    );
    assert.equal(lines.length, 1);
    assert.deepEqual(JSON.parse(lines[0]), {
      v: 1,
      runId: 'run',
      seq: 2,
      type: 'diagnostic',
      payload: metric,
    });
  });
}

// A mocked run withholds core.log, so only this wire can keep which reading left a passed iOS Wait unchecked.
// An ordinary run has both rows in core.log, where the calibration tool reads its timing.
for (const [stage, outcome] of [
  ['cover-layout', 'failed'],
  ['cover-reading', 'ok'],
]) {
  test(`${stage} crosses the diagnostic wire without runtime inputs only in a mocked walk`, () => {
    const lines: string[] = [];
    const writer = createWriter((line) => lines.push(line), 'run');
    const metric = {
      kind: 'metric',
      stage,
      edge: 'point',
      outcome,
      at: 18342,
      line: 11,
      observation: 3,
      ms: 96,
    };
    withInputs(new RunInputs({}, []), () => {
      writer.diagnostic(metric);
      assert.deepEqual(lines, []);
      withMockWorld(mockWorld(), () => writer.diagnostic(metric));
    });
    assert.deepEqual(
      lines.map((line) => JSON.parse(line).payload),
      [metric],
    );
  });
}
