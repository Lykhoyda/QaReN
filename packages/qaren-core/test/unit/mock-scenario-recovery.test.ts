// A named mock scenario holds a walk to the one app that confirmed it: QaReN repairs its own side but never
// launches the app again or attaches to another runtime, either of which would drop the scenario.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { CDPClient } from '../../dist/cdp-client.js';
import { recoverFromRunnerLeak } from '../../dist/handlers/runner-leak-recovery.js';
import { failResult, okResult } from '../../dist/utils.js';
import { inMock, mockWorld } from './qa/judgment-fixtures.ts';

async function recoverLeak(reopens: boolean, reacquires = false) {
  const did: string[] = [];
  const outcome = await recoverFromRunnerLeak(
    { platform: 'ios', appId: 'com.example.synthetic', deviceId: 'fixture-ios' },
    {
      closeSession: async () => (did.push('close'), okResult({})),
      openSession: async ({ attachOnly }) => {
        did.push(attachOnly ? 'attach' : 'launch the app');
        return reopens || !attachOnly ? okResult({}) : failResult('no app', 'NOT_CONNECTED');
      },
      resnapshot: async () => okResult({}),
      parseNodes: () => [{ ref: 'e1', type: 'Button', label: 'Save' }],
      reacquire: async () => {
        did.push('bring the app to the front');
        return reacquires ? okResult({}) : failResult('not brought back', 'NOT_CONNECTED');
      },
      sleep: async () => undefined,
    },
  );
  return [outcome.recovered, outcome.tier ?? outcome.reason, did];
}

test("a mock walk gets out from behind the runner's own app only by attaching to the app that is still running", async () => {
  assert.deepEqual(await inMock(() => recoverLeak(true)), [
    true,
    'attach-only',
    ['close', 'attach'],
  ]);
  assert.deepEqual(await inMock(() => recoverLeak(false)), [
    false,
    'reopen-failed',
    ['close', 'attach'],
  ]);
  // The session stays open when no repair may run: no start is left, or the app is unproven.
  for (const change of [{ starts: 2 }, { readable: false }]) {
    const world = Object.assign(mockWorld(), change);
    assert.deepEqual(await inMock(() => recoverLeak(true), world), [false, 'reopen-failed', []]);
  }
  assert.deepEqual(await recoverLeak(false), [
    true,
    'full-relaunch',
    ['bring the app to the front', 'close', 'attach', 'close', 'launch the app'],
  ]);
});

// A client attached to one runtime, whose next discoveries are only counted.
function attachedClient(discover: () => Promise<string>) {
  const client = new CDPClient();
  client.setLifecycleAuthority(() => false);
  const inside = client as unknown as {
    handleExecutionContextCreated(event: object): void;
    handleClose(code: number): void;
    discoverAndConnect(): Promise<string>;
  };
  Object.assign(client, {
    ws: { readyState: 1 },
    _state: 'connected',
    _connectedTarget: { id: 'app' },
    _autoConnectResolution: { enabled: true },
  });
  inside.handleExecutionContextCreated({ context: { id: 7, uniqueId: 'first' } });
  Object.assign(client, { _helpersInjected: true });
  const { discoverAndConnect } = inside;
  inside.discoverAndConnect = discover;
  const pin = () => client.pinHelperWorld(client.currentHelperToken()!);
  return { client, pin, drop: () => inside.handleClose(1006), discoverAndConnect };
}

test('a pinned debugger is never reconnected, not by a dropped socket, a retry already waiting or a direct call', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  const drops = async (when?: 'before' | 'while reconnecting') => {
    let discoveries = 0;
    const { client, pin, drop } = attachedClient(async () => {
      discoveries += 1;
      throw new Error('no debugger target');
    });
    const token = client.currentHelperToken()!;
    if (when === 'before') pin();
    drop();
    await delay(0);
    if (when === 'while reconnecting') client.pinHelperWorld(token);
    await delay(1_300);
    await client.disconnect();
    return discoveries;
  };
  const [ordinary, before, waiting] = await Promise.all([
    drops(),
    drops('before'),
    drops('while reconnecting'),
  ]);
  assert.ok(ordinary > 1, 'an ordinary client keeps looking');
  assert.deepEqual([before, waiting], [0, 1]);

  const { client, pin, drop, discoverAndConnect } = attachedClient(async () => 'app');
  pin();
  drop();
  for (const call of [
    () => client.autoConnect(),
    () => client.softReconnect(),
    () => client.evaluate('1 + 1'),
    () => discoverAndConnect.call(client),
  ])
    await assert.rejects(call(), { code: 'MOCK_SCENARIO_LOST' });
});
