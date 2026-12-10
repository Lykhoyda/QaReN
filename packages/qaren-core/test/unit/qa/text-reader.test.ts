import '../../helpers/private-tmp.ts';
import assert from 'node:assert/strict';
import childProcess, { type ChildProcess } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { Socket } from 'node:net';
import {
  chmodSync,
  copyFileSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createRunHelper, createTextReader, type RunHelper } from '../../../dist/qa/text-reader.js';

const path = join(import.meta.dirname, '..', '..', '..', 'native', 'darwin-text-reader');
const skipWithoutDarwin = process.platform !== 'darwin' && 'Darwin helper admission requires macOS';
const crop = { width: 1, height: 1, rgb: new Uint8Array(3) };
const ok = { status: 'ok', stdout: '' } as const;

// R1.2: a valid crop reaches the helper, but repeated timeouts remove it from service.
test(
  'two consecutive bounded reads time out before the reader refuses further work',
  { skip: skipWithoutDarwin },
  async () => {
    const attempts: number[] = [];
    const run: RunHelper = async (input) => {
      if (input.timeout === 120_000) return ok;
      assert.deepEqual(input.args, ['1', '1']);
      assert.equal(input.input, crop.rgb);
      attempts.push(input.timeout);
      return attempts.length === 2 ? { status: 'failed', code: 70 } : { status: 'timeout' };
    };
    const reader = createTextReader({ path, run });
    await usingReader(reader, async () => {
      assert.equal(await reader.ready(60_000), true);
      assert.equal(await reader.read(crop), 'timeout');
      assert.equal(await reader.read(crop), 'failed');
      assert.equal(await reader.read(crop), 'timeout');
      assert.equal(reader.state(), 'ready');
      assert.equal(await reader.read(crop), 'timeout');
      assert.equal(reader.state(), 'unavailable');
      assert.equal(await reader.read(crop), 'failed');
      assert.deepEqual(attempts, [5000, 5000, 5000, 5000]);
    });
  },
);

// R1.2 and R1.3: bad helper results do not leak stdout, stderr, or parser details.
test(
  'invalid envelopes, overflow and exit failure return only fixed diagnostics',
  { skip: skipWithoutDarwin },
  async () => {
    const marker = 'Private text sentinel';
    const responses: Awaited<ReturnType<RunHelper>>[] = [
      { status: 'ok', stdout: `{"${marker}` },
      {
        status: 'ok',
        stdout: JSON.stringify({
          version: 1,
          revision: 3,
          lines: [{ text: marker, confidence: 1, box: [0, 0, 2, 1] }],
        }),
      },
      { status: 'ok', stdout: marker.repeat(20_000) },
      { status: 'failed', code: 70 },
    ];
    const log: string[] = [];
    const reader = createTextReader({
      path,
      now: () => 0,
      log: (line) => log.push(line),
      run: async ({ timeout }) => {
        if (timeout === 120_000) return ok;
        const response = responses.shift();
        if (response) return response;
        throw Object.assign(new Error(marker), { stdout: marker, stderr: marker });
      },
    });
    await usingReader(reader, async () => {
      assert.equal(await reader.ready(60_000), true);
      for (let attempt = 0; attempt < 5; attempt++) assert.equal(await reader.read(crop), 'failed');
      assert.deepEqual(log, [
        'drawn-text reader ready in 0 ms',
        'drawn-text reader failed',
        'drawn-text reader failed',
        'drawn-text reader failed',
        'drawn-text reader exit 70',
        'drawn-text reader failed',
      ]);
    });
  },
);

// R1.4: verification owns admission, even when the subprocess boundary is substituted.
test(
  'an altered helper and a linked helper are refused before launch',
  { skip: skipWithoutDarwin },
  () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'qaren-reader-')));
    try {
      const modified = join(dir, 'modified');
      const link = join(dir, 'linked');
      copyFileSync(path, modified);
      copyFileSync(`${path}.json`, `${modified}.json`);
      writeFileSync(modified, Buffer.from([0]), { flag: 'r+', encoding: 'binary' });
      symlinkSync(path, link);
      copyFileSync(`${path}.json`, `${link}.json`);
      let launches = 0;
      const run: RunHelper = async () => {
        launches++;
        return ok;
      };
      for (const candidate of [modified, link]) {
        const reader = createTextReader({ path: candidate, run });
        try {
          assert.equal(reader.state(), 'unavailable');
        } finally {
          reader.stop();
        }
      }
      assert.equal(launches, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  'a writable runtime directory is refused even when both reader files match',
  { skip: skipWithoutDarwin },
  () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'qaren-reader-')));
    try {
      const candidate = join(dir, 'darwin-text-reader');
      copyFileSync(path, candidate);
      copyFileSync(`${path}.json`, `${candidate}.json`);
      chmodSync(dir, 0o777);
      let launches = 0;
      const reader = createTextReader({
        path: candidate,
        run: async () => {
          launches++;
          return ok;
        },
      });
      try {
        assert.equal(reader.state(), 'unavailable');
        assert.equal(launches, 0);
      } finally {
        reader.stop();
      }
    } finally {
      chmodSync(dir, 0o700);
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

// R1.5: the readiness wait expires independently of warm-up; stop cancels its owner.
test(
  'a 60-second readiness wait leaves the warm-up running until stopped',
  { skip: skipWithoutDarwin },
  async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let signal: AbortSignal | undefined;
    const reader = createTextReader({
      path,
      run: (input) => {
        assert.deepEqual(input.args, ['96', '48']);
        assert.equal(input.input?.byteLength, 96 * 48 * 3);
        assert.equal(input.timeout, 120_000);
        signal = input.signal;
        return new Promise((resolve) =>
          signal?.addEventListener('abort', () => resolve({ status: 'failed' }), { once: true }),
        );
      },
    });
    await usingReader(reader, async () => {
      assert.equal(reader.state(), 'warming');
      let returned = false;
      const waiting = reader.ready(60_000).then((ready) => {
        returned = true;
        return ready;
      });
      t.mock.timers.tick(59_999);
      await Promise.resolve();
      assert.equal(returned, false);
      t.mock.timers.tick(1);
      assert.equal(await waiting, false);
      assert.equal(signal?.aborted, false);
      reader.stop();
      assert.equal(signal?.aborted, true);
      assert.equal(await reader.ready(60_000), false);
    });
  },
);

test(
  'stopping during a real launch closes the helper without sending the warm-up image',
  { skip: skipWithoutDarwin },
  async (t) => {
    const started = observeProcesses(t, (file) => {
      if (file === path) queueMicrotask(() => reader.stop());
    });
    const reader = createTextReader({ path });
    await usingReader(reader, async () => {
      assert.equal(await reader.ready(5_000), false);
      assert.ok(started.some(({ file }) => file === '/usr/bin/codesign'));
      await assertNoBytes(started);
    });
  },
);

test(
  'an incorrect live identity refuses the real helper before writing any pixels',
  { skip: skipWithoutDarwin },
  async (t) => {
    const started = observeProcesses(t);
    const run = createRunHelper(['0000000000000000000000000000000000000000']);
    const result = await run({
      path,
      args: ['1', '1'],
      input: crop.rgb,
      timeout: 5000,
      signal: new AbortController().signal,
    });
    assert.equal(started.filter(({ file }) => file === '/usr/bin/codesign').length, 2);
    await assertNoBytes(started);
    assert.equal(result.status, 'failed');
  },
);

function observeProcesses(t: TestContext, onStart: (file: unknown) => void = () => {}) {
  const original = childProcess.execFile;
  const started: { file: unknown; child: ChildProcess; closed: Promise<unknown> }[] = [];
  const spy = t.mock.method(childProcess, 'execFile', (...args: unknown[]) => {
    const child: ChildProcess = Reflect.apply(original, undefined, args);
    started.push({
      file: args[0],
      child,
      closed: new Promise((resolve) => child.once('close', resolve)),
    });
    onStart(args[0]);
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => {
    spy.mock.restore();
    syncBuiltinESMExports();
  });
  return started;
}

async function assertNoBytes(started: ReturnType<typeof observeProcesses>) {
  const helpers = started.filter(({ file }) => file === path);
  assert.equal(helpers.length, 1);
  await Promise.all(started.map(({ closed }) => closed));
  const stdin = helpers[0].child.stdin;
  assert.ok(stdin instanceof Socket);
  assert.equal(stdin.bytesWritten, 0);
}

async function usingReader(
  reader: ReturnType<typeof createTextReader>,
  check: () => Promise<void>,
) {
  try {
    await check();
  } finally {
    reader.stop();
  }
}
