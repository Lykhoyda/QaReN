import '../../helpers/private-tmp.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const root = fileURLToPath(new URL('../../../../../', import.meta.url));
const moduleUrl = (path: string) => new URL(`../../../dist/${path}.js`, import.meta.url).href;

// Intent: a "not on screen" check sends its quoted words into the private React read.
// The real session and its captures run; Metro discovery, the bundle proof, the overlay phase, the device snapshot
// and the debugger socket are synthetic edges. The socket records what the session sends to the app.
test('a session sends an absence read its quoted words, and any other read none', (t) => {
  const scratch = mkdtempSync(join(tmpdir(), 'qaren-absent-session-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const script = `
    import {mock} from 'node:test';
    const {okResult} = await import(${JSON.stringify(moduleUrl('utils'))});
    const edge = async (url, exports) => {
      const real = await import(url);
      mock.module(url, {namedExports: {...real, ...exports}});
    };
    await edge(${JSON.stringify(moduleUrl('cdp/discovery'))}, {waitForExactPortTargets: async () => {}});
    await edge(${JSON.stringify(moduleUrl('qa/prove'))}, {
      prove: async () => ({ok: true, scriptURL: 'http://127.0.0.1:8081/index.bundle', appModules: 3})});
    await edge(${JSON.stringify(moduleUrl('handlers/dev-settings'))}, {clearDevOverlays: async () => okResult({})});
    const {CDPClient} = await import(${JSON.stringify(moduleUrl('cdp-client'))});
    const sent = [];
    CDPClient.prototype.connectExact = async () => {};
    CDPClient.prototype.evaluate = async () => ({value: true});
    CDPClient.prototype.disconnect = async () => {};
    CDPClient.prototype.withPrivateHelperWorld = async (operation) => operation(async (expression) => {
      if (expression.includes('beginQaCapture')) sent.push(expression);
      return {error: 'synthetic end after the start'};
    });
    const {openSession} = await import(${JSON.stringify(moduleUrl('qa/walk'))});
    const {parsePlan, preparePlan} = await import(${JSON.stringify(moduleUrl('qa/plan'))});
    const {ObservedPrivacy} = await import(${JSON.stringify(moduleUrl('qa/privacy'))});
    const plan = '1. Wait for "note-screen"';
    const rect = {x: 0, y: 0, width: 400, height: 800};
    const nodes = [
      {ref: 'e0', index: 0, parentIndex: -1, depth: 0, type: 'Application', rect},
      {ref: 'e1', index: 1, parentIndex: 0, depth: 1, type: 'Button', label: 'Save', rect: {...rect, height: 48}},
    ];
    const session = await openSession(
      {runId: 'synthetic-absent', t0: Date.now(), walkBudgetMs: 8000, attachBudgetMs: 8000, plan,
        prepared: preparePlan(plan, parsePlan(plan).blocks), platform: 'android', appId: 'com.example.synthetic',
        appRoot: ${JSON.stringify(scratch)}, runDir: ${JSON.stringify(scratch)},
        lease: 'synthetic-absent:0123456789abcdef0123456789abcdef',
        target: {deviceId: 'synthetic-android', deviceName: 'Synthetic Android', metroPort: 8081,
          metroUrlForDevice: 'http://127.0.0.1:8081', worktree: ${JSON.stringify(root)}, warmLane: true}},
      () => {}, () => {}, () => {}, new ObservedPrivacy(), undefined, () => {}, undefined,
      async () => 'loaded',
      () => async () => okResult(
        {nodes, truncated: false, normalizationDroppedNodes: 0, keyboardVisible: false},
        {meta: {snapshotVerdict: {state: 'ok', nodeCount: nodes.length, refMapUpdated: true, reasons: []}}}),
      undefined, async () => 41, async () => undefined, async () => ({status: 'deferred', ms: 0}));
    await session.deps.captureScreen({typography: true, absent: 'Report saved'});
    await session.deps.captureScreen({typography: true});
    await session.close();
    console.log('SENT ' + JSON.stringify(sent));
    process.exit(0);
  `;
  const child = spawnSync(
    'bash',
    [
      join(root, 'scripts/qaren-sim-sandbox.sh'),
      process.execPath,
      '--experimental-test-module-mocks',
      '--input-type=module',
      '-e',
      script,
    ],
    {
      cwd: root,
      env: {
        ...process.env,
        QAREN_SANDBOX_DIR: join(scratch, 'sandbox'),
        QAREN_HOME: join(scratch, 'home'),
        QAREN_DEVICE_LEASE: 'synthetic-absent:0123456789abcdef0123456789abcdef',
        TYPESAFE_API_KEY: '',
      },
      encoding: 'utf8',
      timeout: 20_000,
    },
  );
  const sent = /^SENT (.*)$/m.exec(child.stdout)?.[1];
  assert.ok(sent, child.stderr + child.stdout);
  const [asked, ordinary] = JSON.parse(sent);
  assert.match(
    asked,
    /^globalThis\.__QAREN\.beginQaCapture\(true, \{"words":"Report saved",[^]*\}\)$/,
  );
  assert.equal(ordinary, 'globalThis.__QAREN.beginQaCapture(true)');
});
