import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  resetActiveSessionInMemoryForTest,
  setActiveSessionInMemoryForTest,
} from '../../../dist/agent-device-wrapper.js';
import { clearRefMap, refCenter } from '../../../dist/fast-runner-ref-map.js';
import { createDeviceSnapshotHandler } from '../../../dist/handlers/device-session.js';
import {
  _setFetchForTest,
  _setRunnerStateForTest,
  runIOS,
} from '../../../dist/runners/qaren-ios-runner-client.js';
import {
  _setAndroidRunnerStateForTest,
  _setFetchForTest as _setAndroidFetchForTest,
  runAndroid,
} from '../../../dist/runners/qaren-android-runner-client.js';
import {
  REQUIRED_ANDROID_COMMANDS,
  REQUIRED_ANDROID_FEATURES,
  REQUIRED_IOS_COMMANDS,
  REQUIRED_IOS_FEATURES,
  RUNNER_PROTOCOL_VERSION,
  getPluginVersion,
} from '../../../dist/runners/protocol.js';
import { QA_READ_ONLY_CAPABILITY } from '../../../dist/runners/qa-native-policy.js';
import { parseEnvelope } from '../../helpers/result-helpers.js';

test('runIOS snapshot preserves evidenced native hierarchy and coverage without changing refs or exposing values', async (t) => {
  clearRefMap();
  _setRunnerStateForTest({
    port: 22088,
    pid: 999999,
    deviceId: 'sim',
    bundleId: 'com.test',
    startedAt: 'now',
  });
  t.after(() => {
    _setFetchForTest(globalThis.fetch);
    _setRunnerStateForTest(null);
    clearRefMap();
  });

  async function snapshot(data: Record<string, unknown>) {
    _setFetchForTest(async () => Response.json({ ok: true, data }));
    const result = await runIOS({ command: 'snapshot' });
    assert.equal(result.isError, undefined);
    const envelope = parseEnvelope(result);
    assert.equal(envelope.ok, true);
    return envelope;
  }

  const rect = { x: 10, y: 20, width: 100, height: 40 };
  const root = { index: 0, type: 'Application', rect, depth: 0 };
  const branch = { index: 1, type: 'Other', rect, depth: 1, parentIndex: 0 };
  const capture = await snapshot({
    nodes: [
      root,
      branch,
      { index: 2, type: 'Other', depth: 2, parentIndex: 1 },
      {
        index: 3,
        type: 'Button',
        label: 'Continue',
        identifier: 'continue',
        rect,
        enabled: false,
        hittable: false,
        depth: 4,
        parentIndex: 1,
        value: 'private-input',
        focused: true,
      },
    ],
    truncated: true,
    keyboardVisible: false,
    snapshotGeneration: 17,
  });
  assert.deepEqual(capture.data, {
    nodes: [
      { ref: '@e0', ...root },
      { ref: '@e1', ...branch },
      {
        ref: '@e3',
        index: 3,
        type: 'Button',
        label: 'Continue',
        identifier: 'continue',
        rect,
        enabled: false,
        hittable: false,
        depth: 4,
        parentIndex: 1,
      },
    ],
    normalizationDroppedNodes: 1,
    truncated: true,
    keyboardVisible: false,
    snapshotGeneration: 17,
  });
  assert.equal(capture.meta?.snapshotVerdict?.state, 'ok');
  assert.equal(capture.meta?.snapshotVerdict?.refMapUpdated, true);
  assert.deepEqual(refCenter('@e3'), { x: 60, y: 40 });
  assert.equal(refCenter('@e2'), null);

  const legacyNodes = [
    { type: 'Button', rect },
    { type: 'Other' },
    { index: 7, type: 'Other', rect },
    { type: 'TextField', rect, value: 'private-input', focused: false },
  ];
  const legacy = await snapshot({ nodes: legacyNodes });
  assert.deepEqual(legacy.data, {
    nodes: [
      { ref: '@e0', type: 'Button', rect },
      { ref: '@e7', index: 7, type: 'Other', rect },
      { ref: '@e1', type: 'TextField', rect },
    ],
    normalizationDroppedNodes: 1,
  });
  assert.deepEqual(refCenter('@e7'), { x: 60, y: 40 });
  assert.deepEqual(refCenter('@e1'), { x: 60, y: 40 });

  for (const truncated of [true, false, undefined, null, 0, 1, 'false']) {
    const envelope = await snapshot({ nodes: [root], truncated });
    assert.equal(envelope.data.normalizationDroppedNodes, 0);
    if (typeof truncated === 'boolean') {
      assert.equal(envelope.data.truncated, truncated);
    } else {
      assert.equal(Object.hasOwn(envelope.data, 'truncated'), false);
    }
  }

  for (const field of ['index', 'parentIndex', 'depth']) {
    for (const invalid of [null, '1', true, -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      const envelope = await snapshot({ nodes: [root, { ...branch, [field]: invalid }] });
      assert.equal(envelope.data.normalizationDroppedNodes, 0);
      assert.equal(
        Object.hasOwn(envelope.data.nodes[1], field),
        false,
        `${field} must not retain ${JSON.stringify(invalid)}`,
      );
    }
  }

  for (const nodes of [
    [root, { ...branch, parentIndex: 1 }],
    [root, { ...branch, parentIndex: 2 }],
    [root, { ...branch, index: 3, parentIndex: 2 }],
    [{ index: 0, type: 'Other' }, branch],
    [{ type: 'Other', rect }, branch],
    [root, { type: 'Button', rect, parentIndex: 0 }],
  ]) {
    const envelope = await snapshot({ nodes });
    assert.equal(
      Object.hasOwn(envelope.data.nodes.at(-1), 'parentIndex'),
      false,
      'no self, forward, dangling or synthetic-index parent relationships',
    );
  }

  const empty = await snapshot({ nodes: [], truncated: false });
  assert.deepEqual(empty.data, { nodes: [], normalizationDroppedNodes: 0, truncated: false });
  assert.equal(empty.meta?.snapshotVerdict?.state, 'degraded');
  assert.equal(empty.meta?.snapshotVerdict?.refMapUpdated, false);
  assert.deepEqual(refCenter('@e0'), { x: 60, y: 40 });
});

test('runIOS snapshot reports a rectless observation dropped from 31 native nodes without changing truncation', async (t) => {
  clearRefMap();
  _setRunnerStateForTest({
    port: 22088,
    pid: 999999,
    deviceId: 'sim',
    bundleId: 'com.test',
    startedAt: 'now',
  });
  t.after(() => {
    _setFetchForTest(globalThis.fetch);
    _setRunnerStateForTest(null);
    clearRefMap();
  });

  const rect = { x: 10, y: 20, width: 100, height: 40 };
  const nodes = Array.from({ length: 31 }, (_, index) => ({
    index,
    type: 'Button',
    ...(index === 15 ? {} : { rect }),
  }));
  _setFetchForTest(async () => Response.json({ ok: true, data: { nodes, truncated: false } }));

  const result = await runIOS({ command: 'snapshot' });
  assert.equal(result.isError, undefined);
  const envelope = parseEnvelope(result);
  assert.equal(envelope.ok, true);
  assert.equal(envelope.data.nodes.length, 30);
  assert.equal(envelope.data.truncated, false);
  assert.equal(envelope.data.normalizationDroppedNodes, 1);
  assert.equal(envelope.data.nodes[14].ref, '@e14');
  assert.equal(envelope.data.nodes[15].ref, '@e16');
  assert.equal(refCenter('@e15'), null);
  assert.deepEqual(refCenter('@e16'), { x: 60, y: 40 });
});

test('runIOS snapshot keeps the selected state a selection-only control reports', async (t) => {
  clearRefMap();
  _setRunnerStateForTest({
    port: 22088,
    pid: 999999,
    deviceId: 'sim',
    bundleId: 'com.test',
    startedAt: 'now',
  });
  t.after(() => {
    _setFetchForTest(globalThis.fetch);
    _setRunnerStateForTest(null);
    clearRefMap();
  });
  const rect = { x: 10, y: 20, width: 100, height: 40 };
  _setFetchForTest(async () =>
    Response.json({
      ok: true,
      data: {
        nodes: [
          { index: 0, type: 'Application', rect, depth: 0 },
          {
            index: 1,
            type: 'Button',
            label: 'Male',
            rect,
            depth: 1,
            parentIndex: 0,
            selected: true,
          },
          { index: 2, type: 'Button', label: 'Female', rect, depth: 1, parentIndex: 0 },
        ],
        truncated: false,
        keyboardVisible: false,
      },
    }),
  );
  const envelope = parseEnvelope(await runIOS({ command: 'snapshot' }));
  const nodes = (envelope.data as { nodes: { label?: string; selected?: boolean }[] }).nodes;
  assert.equal(nodes.find((n) => n.label === 'Male')?.selected, true);
  assert.equal(Object.hasOwn(nodes.find((n) => n.label === 'Female')!, 'selected'), false);
});

test('runAndroid QA snapshot keeps only explicit heading, scrollability, clickability and label evidence', async (t) => {
  clearRefMap();
  _setAndroidRunnerStateForTest({
    hostPort: 22089,
    devicePort: 22089,
    pid: process.pid,
    deviceId: 'test-emulator',
    bundleId: 'com.test',
    startedAt: 'now',
  });
  t.after(() => {
    _setAndroidFetchForTest(globalThis.fetch);
    _setAndroidRunnerStateForTest(null);
    clearRefMap();
  });
  const rect = { x: 0, y: 0, width: 1080, height: 200 };
  _setAndroidFetchForTest(async (url) => {
    if (String(url).endsWith('/health'))
      return Response.json({
        ok: true,
        protocolVersion: RUNNER_PROTOCOL_VERSION,
        runnerVersion: getPluginVersion(),
        commands: REQUIRED_ANDROID_COMMANDS,
        capabilities: [...REQUIRED_ANDROID_FEATURES, QA_READ_ONLY_CAPABILITY],
      });
    return Response.json({
      ok: true,
      data: {
        nodes: [
          { index: 0, depth: 0, type: 'Application', rect },
          {
            index: 1,
            depth: 1,
            parentIndex: 0,
            type: 'android.view.View',
            label: 'Section title',
            visibleToUser: true,
            heading: true,
            scrollable: true,
            clickable: true,
            identifierIsLabel: true,
            drawingOrder: 2,
            ownText: true,
            rect,
          },
          {
            index: 2,
            depth: 1,
            parentIndex: 0,
            type: 'android.widget.TextView',
            label: 'Body',
            visibleToUser: true,
            scrollable: false,
            clickable: false,
            drawingOrder: 0,
            rect,
          },
          {
            index: 3,
            depth: 1,
            parentIndex: 0,
            type: 'android.view.View',
            clickable: 'false',
            identifierIsLabel: 'false',
            drawingOrder: '3',
            ownText: 'true',
            frameOnlyText: 'true',
            rect,
          },
          {
            index: 4,
            depth: 1,
            parentIndex: 0,
            type: 'android.widget.EditText',
            label: '••••••••',
            visibleToUser: true,
            enabled: false,
            secure: true,
            frameOnlyText: true,
            rect,
          },
        ],
        truncated: false,
        normalizationDroppedNodes: 0,
        snapshotGeneration: 1,
        keyboardVisible: false,
      },
    });
  });
  const envelope = parseEnvelope(
    await runAndroid({
      command: 'snapshot',
      deviceId: 'test-emulator',
      bundleId: 'com.test',
      qaReadOnly: true,
    }),
  );
  const nodes = (
    envelope.data as {
      nodes: {
        label?: string;
        heading?: boolean;
        scrollable?: boolean;
        clickable?: boolean;
        identifierIsLabel?: boolean;
        drawingOrder?: number;
        ownText?: boolean;
        frameOnlyText?: boolean;
      }[];
    }
  ).nodes;
  assert.equal(nodes.find((n) => n.label === 'Section title')?.heading, true);
  assert.equal(Object.hasOwn(nodes.find((n) => n.label === 'Body')!, 'heading'), false);
  // Both values of the runner's scrollable report are kept; a false one is what the core acts on.
  assert.equal(nodes.find((n) => n.label === 'Section title')?.scrollable, true);
  assert.equal(nodes.find((n) => n.label === 'Body')?.scrollable, false);
  assert.deepEqual(
    nodes.map((n) => n.clickable),
    [undefined, true, false, undefined, undefined],
  );
  assert.equal(Object.hasOwn(nodes[0], 'clickable'), false);
  // Without this fact the core would take a label that several fields share for the testID of one.
  assert.deepEqual(
    nodes.map((n) => n.identifierIsLabel),
    [undefined, true, undefined, undefined, undefined],
  );
  assert.deepEqual(
    nodes.map((n) => n.drawingOrder),
    [undefined, 2, 0, undefined, undefined],
  );
  // Without this fact the words of a React Native link, which Android reports as a plain view, are not read as text.
  assert.deepEqual(
    nodes.map((n) => n.ownText),
    [undefined, true, undefined, undefined, undefined],
  );
  // Without this fact a view over one text and a turned-off field holds one place, and QaReN does not look for a cover.
  assert.deepEqual(
    nodes.map((n) => n.frameOnlyText),
    [undefined, undefined, undefined, undefined, true],
  );
  assert.equal(Object.hasOwn(nodes[3], 'clickable'), false);
});

// The words of an Android list decide whether a view lies over it, and only the runner sees the picture they come from.
test('an Android device snapshot asks the runner for the paint of the words only when told to and keeps each answer', async (t) => {
  clearRefMap();
  _setAndroidRunnerStateForTest({
    hostPort: 22089,
    devicePort: 22089,
    pid: process.pid,
    deviceId: 'test-emulator',
    bundleId: 'com.test',
    startedAt: 'now',
  });
  setActiveSessionInMemoryForTest({
    name: 'word-paint',
    platform: 'android',
    deviceId: 'test-emulator',
    appId: 'com.test',
    openedAt: 'now',
  });
  t.after(() => {
    resetActiveSessionInMemoryForTest();
    _setAndroidFetchForTest(globalThis.fetch);
    _setAndroidRunnerStateForTest(null);
    clearRefMap();
  });
  const requests: { command?: string; textPaint?: boolean }[] = [];
  let paintMissed: unknown = 'moved';
  _setAndroidFetchForTest(async (url, init) => {
    if (String(url).endsWith('/health'))
      return Response.json({
        ok: true,
        protocolVersion: RUNNER_PROTOCOL_VERSION,
        runnerVersion: getPluginVersion(),
        commands: REQUIRED_ANDROID_COMMANDS,
        capabilities: [...REQUIRED_ANDROID_FEATURES, QA_READ_ONLY_CAPABILITY],
      });
    requests.push(JSON.parse(String(init?.body)));
    const word = (index: number, textPainted?: unknown, ownText?: unknown) => ({
      index,
      depth: 1,
      parentIndex: 0,
      type: 'android.widget.TextView',
      label: `Row ${index}`,
      visibleToUser: true,
      rect: { x: 0, y: index * 100, width: 1080, height: 80 },
      ...(textPainted === undefined ? {} : { textPainted }),
      ...(ownText === undefined ? {} : { ownText }),
    });
    return Response.json({
      ok: true,
      data: {
        nodes: [
          {
            index: 0,
            depth: 0,
            type: 'Application',
            rect: { x: 0, y: 0, width: 1080, height: 2340 },
          },
          word(1, true, true),
          word(2, false, 'true'),
          word(3),
          word(4, 'true'),
        ],
        paintMissed,
        truncated: false,
        normalizationDroppedNodes: 0,
        snapshotGeneration: 1,
        keyboardVisible: false,
      },
    });
  });
  const snapshot = createDeviceSnapshotHandler();
  const read = async (textPaint?: boolean) =>
    parseEnvelope(await snapshot({ action: 'snapshot', qaReadOnly: true, textPaint })).data as {
      nodes: { textPainted?: boolean; ownText?: boolean }[];
      paintMissed?: string;
    };
  const { nodes, paintMissed: reason } = await read(true);
  assert.deepEqual(
    nodes.map((node) => node.textPainted),
    [undefined, true, false, undefined, undefined],
  );
  assert.deepEqual(
    nodes.map((node) => node.ownText),
    [undefined, true, undefined, undefined, undefined],
  );
  assert.equal(reason, 'moved');
  paintMissed = 'a reason of a newer runner';
  assert.equal((await read()).paintMissed, undefined);
  assert.deepEqual(
    requests.map((request) => request.textPaint),
    [true, undefined],
  );
});

test('runAndroid only carries an integral app-alert window index on the QA snapshot surface', async (t) => {
  clearRefMap();
  _setAndroidRunnerStateForTest({
    hostPort: 22089,
    devicePort: 22089,
    pid: process.pid,
    deviceId: 'test-emulator',
    bundleId: 'com.test',
    startedAt: 'now',
  });
  t.after(() => {
    _setAndroidFetchForTest(globalThis.fetch);
    _setAndroidRunnerStateForTest(null);
    clearRefMap();
  });

  for (const [qaReadOnly, marker] of [
    [true, 1],
    [true, '1'],
    [true, undefined],
    [true, 1.5],
    [false, 1],
  ] as const) {
    _setAndroidFetchForTest(async (url) => {
      if (String(url).endsWith('/health'))
        return Response.json({
          ok: true,
          protocolVersion: RUNNER_PROTOCOL_VERSION,
          runnerVersion: getPluginVersion(),
          commands: REQUIRED_ANDROID_COMMANDS,
          capabilities: [...REQUIRED_ANDROID_FEATURES, QA_READ_ONLY_CAPABILITY],
        });
      return Response.json({
        ok: true,
        data: {
          nodes: [
            {
              index: 0,
              depth: 0,
              type: 'Application',
              rect: { x: 0, y: 0, width: 10, height: 10 },
            },
          ],
          appAlertWindowIndex: marker,
        },
      });
    });
    const envelope = parseEnvelope(await runAndroid({ command: 'snapshot', qaReadOnly }));
    assert.equal(envelope.ok, true);
    assert.equal(Object.hasOwn(envelope.data, 'appAlertWindowIndex'), qaReadOnly && marker === 1);
  }
});

test('QA snapshots retain emitted, normalized and dropped kinds without publishing producer diagnostics', async (t) => {
  clearRefMap();
  _setRunnerStateForTest({
    port: 22088,
    pid: process.pid,
    deviceId: 'sim',
    bundleId: 'com.test',
    startedAt: 'now',
  });
  t.after(() => {
    _setFetchForTest(globalThis.fetch);
    _setRunnerStateForTest(null);
    clearRefMap();
  });
  const rect = { x: 0, y: 0, width: 100, height: 40 };
  let snapshotDiagnostics: unknown = {
    v: 1,
    viewportSource: 'app',
    viewport: [-1.2, 2.6, 100, 200],
    label: 'SECRET-DIAGNOSTIC',
  };
  const data = () => ({
    nodes: [
      { index: 0, type: 'TextField', rect, enabled: false, hittable: false },
      { index: 1, type: 'SearchField' },
      { index: 2, type: 'SECRET-CUSTOM-TYPE', rect },
    ],
    snapshotDiagnostics,
  });
  let requests = 0;
  _setFetchForTest(async (url) => {
    if (String(url).endsWith('/health'))
      return Response.json({
        ok: true,
        protocolVersion: 2,
        commands: REQUIRED_IOS_COMMANDS,
        capabilities: [...REQUIRED_IOS_FEATURES, 'QA_READ_ONLY_V1'],
      });
    requests++;
    return Response.json({ ok: true, data: data() });
  });
  const qa = parseEnvelope(await runIOS({ command: 'snapshot', qaReadOnly: true }));
  assert.equal(requests, 1);
  assert.deepEqual(qa.data.snapshotDiagnostics, {
    viewportStatus: 'collected',
    viewportSource: 'app',
    viewport: [-1, 3, 100, 200],
    emittedCount: 3,
    normalizedCount: 2,
    missingRectCount: 1,
    emittedByKind: [1, 0, 0, 1, 0, 0, 0, 0, 0, 1],
    normalizedByKind: [1, 0, 0, 0, 0, 0, 0, 0, 0, 1],
    missingRectByKind: [0, 0, 0, 1, 0, 0, 0, 0, 0, 0],
  });
  assert.equal(JSON.stringify(qa.data.snapshotDiagnostics).includes('SECRET'), false);
  const ordinary = parseEnvelope(await runIOS({ command: 'snapshot' }));
  assert.equal(Object.hasOwn(ordinary.data, 'snapshotDiagnostics'), false);
  assert.deepEqual(
    ordinary.data.nodes.map((n: { ref: string }) => n.ref),
    ['@e0', '@e2'],
  );
  for (const [input, status] of [
    [undefined, 'missing'],
    [null, 'invalid'],
    [{ v: 1, viewportSource: 'unbounded', viewport: null }, 'collected'],
    [{ v: 1, viewportSource: 'app', viewport: null }, 'invalid'],
  ] as const) {
    snapshotDiagnostics = input;
    const result = parseEnvelope(await runIOS({ command: 'snapshot', qaReadOnly: true }));
    assert.equal(result.data.snapshotDiagnostics.viewportStatus, status);
    assert.equal(result.data.snapshotDiagnostics.emittedCount, 3);
  }
});
