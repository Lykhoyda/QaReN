// The bug: on iOS the tap of a Fill pressed a raised view over its field. A session has to hand on that no tap may go
// out, or the runner gets the Fill after all. In its own file, because a closed session ends every send of its process.
import '../../helpers/private-tmp.ts';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import {
  _setRunAgentDeviceForTest,
  setActiveSessionInMemoryForTest,
} from '../../../dist/agent-device-wrapper.js';
import { QaDispatchContext } from '../../../dist/domain/qa-dispatch.js';
import { updateRefMapFromFlat } from '../../../dist/fast-runner-ref-map.js';
import { parsePlan, preparePlan } from '../../../dist/qa/plan.js';
import { ObservedPrivacy } from '../../../dist/qa/privacy.js';
import { openSession } from '../../../dist/qa/walk.js';
import { okResult } from '../../../dist/utils.js';

const APP = 'com.example.synthetic';
const DEVICE = '00000000-0000-0000-0000-000000000000';
const FIELD = {
  ref: '@e1',
  identifier: 'name',
  label: 'Name',
  type: 'TextField',
  rect: { x: 16, y: 157, width: 370, height: 40 },
};
const TREE = [
  { ref: 'e0', index: 0, parentIndex: -1, depth: 0, type: 'Application', rect: FIELD.rect },
  { ...FIELD, ref: 'e1', index: 1, parentIndex: 0, depth: 1 },
];

test('a session sends the runner no Fill whose tap is withheld, but the one that has an open point', async () => {
  const plan = '1. Fill "name" with "Milk"';
  const session = await openSession(
    {
      runId: 'synthetic-withheld',
      t0: Date.now(),
      walkBudgetMs: 6000,
      attachBudgetMs: 2000,
      plan,
      prepared: preparePlan(plan, parsePlan(plan).blocks!),
      platform: 'ios',
      appId: APP,
      appRoot: tmpdir(),
      runDir: tmpdir(),
      lease: 'synthetic-withheld:0123456789abcdef0123456789abcdef',
      target: {
        deviceId: DEVICE,
        deviceName: 'Synthetic iPhone',
        metroPort: 65535,
        metroUrlForDevice: 'http://127.0.0.1:65535',
        worktree: tmpdir(),
      },
      appSource: 'installed',
    },
    () => {},
    () => {},
    () => {},
    new ObservedPrivacy(),
    undefined,
    () => {},
    undefined,
    undefined,
    () => async () =>
      okResult(
        {
          appProcessIdentifier: 41,
          nodes: TREE,
          truncated: false,
          normalizationDroppedNodes: 0,
        },
        {
          meta: {
            snapshotVerdict: { state: 'ok', nodeCount: 2, refMapUpdated: true, reasons: [] },
          },
        },
      ),
    async () => ({ active: false, warning: null, fromCache: false, scanMs: 0 }),
    async () => 41,
  );
  setActiveSessionInMemoryForTest({
    name: 'synthetic-withheld',
    platform: 'ios',
    deviceId: DEVICE,
    appId: APP,
    openedAt: new Date().toISOString(),
  });
  const show = () =>
    updateRefMapFromFlat([FIELD], { snapshotGeneration: 7, keyboardVisible: false });
  const sent: string[] = [];
  const tapped: unknown[] = [];
  type Sent = { exactTarget?: { operationToken?: string; focusX?: number; focusY?: number } };
  _setRunAgentDeviceForTest(async ([command, , text]: string[], { exactTarget }: Sent) => {
    sent.push(command);
    if (command === 'verify-input')
      return okResult({
        verifyVerdict: text === '' || exactTarget?.operationToken ? 'exact' : 'mismatch',
        verifyStable: true,
      });
    if (command === 'fill') {
      tapped.push([exactTarget?.focusX, exactTarget?.focusY]);
      return okResult({ typed: true });
    }
    show();
    return okResult({ nodes: [FIELD] });
  });
  show();
  try {
    const context = new QaDispatchContext(10_000, () => 1);
    const withheldTap = 'a raised view takes its touch';
    const fill = (options: { withheldTap: string; openPoint?: { x: number; y: number } }) =>
      session.deps.fill('@e1', 'Milk', context, false, undefined, undefined, options);
    const { error, mutation } = await fill({ withheldTap });
    assert.deepEqual(sent, ['snapshot', 'verify-input']);
    assert.equal(error, 'FOCUS_TARGET_OCCLUDED: a raised view takes its touch');
    assert.equal(mutation, 'none');
    const { ok } = await fill({ withheldTap, openPoint: { x: 200, y: 160 } });
    assert.equal(ok, true);
    assert.deepEqual(tapped, [[200, 160]]);
  } finally {
    await session.close();
  }
});
