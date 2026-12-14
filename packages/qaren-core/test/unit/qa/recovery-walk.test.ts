import '../../helpers/private-tmp.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { SendLedger, withLedger } from '../../../dist/qa/fixture/send-ledger.js';
import { captureScreen } from '../../../dist/qa/capture.js';
import { runPlan } from '../../../dist/qa/walker.js';
import { parsePlan } from '../../../dist/qa/plan.js';
import { authoredAndroidBlur } from '../../../dist/qa/android-ime.js';
import { element, screen, scriptedJudge, walker } from './judgment-fixtures.ts';
import {
  runAndroid,
  _setAndroidRunnerStateForTest,
  _setFetchForTest as androidFetch,
} from '../../../dist/runners/qaren-android-runner-client.js';
import {
  runIOS,
  _setRunnerStateForTest,
  _setFetchForTest as iosFetch,
} from '../../../dist/runners/qaren-ios-runner-client.js';
import {
  REQUIRED_ANDROID_COMMANDS,
  REQUIRED_ANDROID_FEATURES,
  REQUIRED_IOS_COMMANDS,
  REQUIRED_IOS_FEATURES,
} from '../../../dist/runners/protocol.js';

const app = 'com.rndevagent.testapp';

function journey(t: TestContext, ios: boolean) {
  const path = join(mkdtempSync(join(tmpdir(), 'walk-history-')), 'recovery-sends.jsonl');
  const record = new SendLedger();
  const { deps } = walker(
    [],
    scriptedJudge(() => assert.fail('literal plan')),
  );
  deps.platform = ios ? 'ios' : 'android';
  deps.presenceUnavailable = true;
  if (!ios) deps.recoverFront = async () => ({ kind: 'not-applicable' });
  const commands: {
    command: string;
    qaReadRole?: string;
    qaReadLine?: number;
    qaFrontEdge?: boolean;
  }[] = [];
  const state = {
    pid: process.pid,
    deviceId: 'reader',
    bundleId: app,
    startedAt: new Date().toISOString(),
  };
  if (ios) _setRunnerStateForTest({ ...state, port: 22088 });
  else
    _setAndroidRunnerStateForTest({
      ...state,
      hostPort: 22089,
      devicePort: 22089,
      schemaVersion: 1,
      protocolVersion: 2,
    });
  const setFetch = ios ? iosFetch : androidFetch;
  setFetch(async (url, init) => {
    if (String(url).endsWith('/health'))
      return Response.json({
        ok: true,
        protocolVersion: 2,
        commands: ios
          ? REQUIRED_IOS_COMMANDS
          : [...REQUIRED_ANDROID_COMMANDS, 'playProtectDecline'],
        capabilities: [
          ...(ios ? REQUIRED_IOS_FEATURES : REQUIRED_ANDROID_FEATURES),
          'QA_READ_ONLY_V1',
          'PLAY_PROTECT_DECLINE_V1',
        ],
      });
    const body = JSON.parse(String(init?.body));
    commands.push(body);
    return Response.json({ ok: true, v: 2, data: { nodes: [], keyboardVisible: false } });
  });
  t.after(() => {
    record.finish();
    _setRunnerStateForTest(null);
    _setAndroidRunnerStateForTest(null);
    setFetch(globalThis.fetch);
  });
  const snapshot = () =>
    (ios ? runIOS : runAndroid)({ command: 'snapshot', qaReadOnly: true, bundleId: app });
  return {
    deps,
    commands,
    snapshot,
    async run(line: number, action: string, role: 'after-press' | 'after-blur') {
      assert.ok(record.arm(path, { line, role }));
      const plan = parsePlan('\n'.repeat(line - 1) + `1. ${action}\n`);
      const result = await withLedger(record, () => runPlan(plan.blocks!, deps));
      record.finish();
      const history = readFileSync(path, 'utf8')
        .trimEnd()
        .split('\n')
        .map((l) => JSON.parse(l));
      return {
        result,
        history,
        terms: Object.fromEntries(
          history.filter((r) => r.kind === 'deadline').map((r) => [r.term, r.value]),
        ),
      };
    },
  };
}

for (const ios of [true, false]) {
  test(`${ios ? 'iOS' : 'Android'} Tasks: settle reads precede COMPLETED and only the next walker read qualifies`, async (t) => {
    const { deps, commands, snapshot, run } = journey(t, ios);
    let pressed = false;
    deps.captureScreen = async () => {
      await snapshot();
      return screen([
        pressed ? element('@title', 'To do', { kind: 'text' }) : element('@tasks', 'Tasks'),
      ]);
    };
    deps.press = async (_ref, context) => {
      context.authorize();
      pressed = true;
      if (ios) await runIOS({ command: 'snapshot', advisorySnapshot: true, bundleId: app });
      else await runAndroid({ command: 'isWindowUpdating', qaReadOnly: true, bundleId: app });
      return { ok: true, proven: false };
    };
    const { history, result, terms } = await run(13, 'Tap "Tasks"', 'after-press');
    assert.equal(result.verdict, 'PASS', JSON.stringify(result));
    const settle = commands.findIndex((r) =>
      ios ? r.command === 'snapshot' && !r.qaReadOnly : r.command === 'isWindowUpdating',
    );
    assert.ok(settle > 0);
    assert.deepEqual(
      commands.flatMap((r, i) => (r.qaReadRole ? [[i, r.qaReadRole, r.qaReadLine]] : [])),
      [[settle + 1, 'after-press', 13]],
    );
    assert.deepEqual(
      history.filter((r) => r.kind === 'dispatch').map((r) => r.stage),
      ['accepted', 'completed'],
    );
    assert.equal(terms.item, null);
    assert.ok('read' in terms);
    assert.ok('caller' in terms);
    assert.equal(history.filter((r) => r.kind === 'tagged').length, 1);
  });
}

for (const mode of ['acknowledged', 'retired', 'changed pid', 'lost admission']) {
  test(`Hide: ${mode} after blur, no pre-send capture or fallback can trigger the tag`, async (t) => {
    const { deps, commands, snapshot, run } = journey(t, false);
    const claimed = {};
    let shown = true;
    const steps: string[] = [];
    deps.captureScreen = async (opts) => {
      assert.equal(opts?.hideGuardRead, true);
      steps.push('capture');
      await snapshot();
      return captureScreen({
        appId: app,
        requirePrivateInputs: true,
        hideGuardRead: true,
        now: deps.now,
        native: async () => {
          const nodes = [
            'Application',
            'Window',
            'android.widget.TextView',
            ...(shown ? ['Keyboard'] : []),
          ].map((type, index) => ({
            type,
            index,
            ref: `@e${index}`,
            depth: index === 0 ? 0 : 1,
            ...(index ? { parentIndex: 0 } : {}),
            label: index === 2 ? 'Tasks' : '',
            identifier: '',
            packageName: app,
            enabled: true,
            hittable: true,
            rect: { x: 0, y: index * 100, width: 400, height: 100 },
          }));
          return {
            nodes,
            keyboardVisible: shown,
            focusedWindowId: 1,
            truncated: false,
            normalizationDroppedNodes: 0,
            snapshotVerdict: {
              state: 'ok',
              refMapUpdated: true,
              nodeCount: nodes.length,
              reasons: [],
            },
          };
        },
        react: async () => ({
          verdict: { state: 'ok', path: 'interactive', complete: true },
          hostEvidence: { hosts: [], complete: true },
          interactive: [],
        }),
      });
    };
    deps.keyboardHide = {
      async admit() {
        steps.push('admit');
        return { ok: true, authority: !shown && mode === 'lost admission' ? {} : claimed };
      },
      async appProcess() {
        steps.push('pid');
        return !shown && mode === 'changed pid' ? 4243 : 4242;
      },
      async state() {
        return { kind: 'state', ime: shown ? 'shown' : 'absent' };
      },
      runtimeWorld: () => 1,
      blur(request) {
        return authoredAndroidBlur(
          {
            helperWorldGeneration: 1,
            withPrivateHelperWorld: (op) =>
              op(async (_expr, _timeout, authored) => {
                steps.push('blur');
                authored?.onDispatched();
                shown = mode === 'retired';
                return !shown;
              }),
          },
          { ...request, remainingMs: () => request.budgetMs, authorityCurrent: () => true },
        );
      },
      async native(request) {
        await request.preSend();
        request.context.authorize();
        request.evidence.nativeDispatched();
        steps.push('native');
        shown = false;
        return 'acknowledged';
      },
    };
    const { history, result, terms } = await run(16, 'Hide the keyboard', 'after-blur');
    assert.equal(
      result.verdict,
      mode === 'acknowledged' || mode === 'retired' ? 'PASS' : 'FAIL',
      JSON.stringify({ result, steps }),
    );
    assert.equal(steps.filter((s) => s === 'blur').length, 1);
    assert.equal(steps.includes('native'), mode === 'retired');
    assert.deepEqual(
      commands.flatMap((r, i) => (r.qaReadRole ? [[i, r.qaReadRole, r.qaReadLine]] : [])),
      mode === 'acknowledged' ? [[2, 'after-blur', 16]] : [],
    );
    assert.equal(terms['hide-line'], 15000);
    assert.equal(terms['hide-settle'], 6000);
    assert.equal(history.find((r) => r.kind === 'blur')?.acknowledged, mode !== 'retired');
    if (mode === 'acknowledged') {
      assert.deepEqual(steps.slice(steps.indexOf('blur'), steps.indexOf('blur') + 4), [
        'blur',
        'admit',
        'pid',
        'capture',
      ]);
      const tagged = history.findIndex((r) => r.kind === 'tagged');
      assert.equal(commands[2].qaFrontEdge, true);
      assert.equal(history[tagged + 1].qaFrontEdge, true);
      assert.deepEqual(
        history.filter((r) => r.kind === 'hide-pair').map((r) => [r.ime, r.postSend]),
        [
          ['shown', false],
          ['shown', false],
          ['absent', true],
        ],
      );
      assert.ok(history.slice(0, tagged).some((r) => r.kind === 'hide-guard' && r.postSend));
    }
  });
}
