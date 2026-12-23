// Intent: no core test reads or writes the QaReN home of the person running it, so two test files
// running at once cannot change each other's result.
import '../helpers/private-tmp.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';

const core = resolve(import.meta.dirname, '../..');
const wrapper = join(core, 'dist/agent-device-wrapper.js');
const { scripts } = JSON.parse(readFileSync(join(core, 'package.json'), 'utf8')) as {
  scripts: Record<string, string>;
};
const personal = { platform: 'android', deviceId: 'emulator-5554', appId: 'personal.app' };

// Each stand-in test file reports the session it found and its home, then saves a session.
const fixture = `
import { test } from 'node:test';
import { writeFileSync } from 'node:fs';
test('stand-in', async () => {
  const core = await import(${JSON.stringify(wrapper)});
  const report = { found: core.getActiveSession(), home: process.env.QAREN_HOME };
  writeFileSync(process.env.REPORTS + '/' + process.pid, JSON.stringify(report));
  core.setActiveSession({ platform: 'ios', deviceId: 'STAND-IN', appId: 'stand.in' });
});
`;

for (const [name, script] of Object.entries(scripts)) {
  if (!script.includes('node --test')) continue;
  test(`yarn ${name} gives every test file its own QaReN home`, () => {
    // The script runs as written, in a folder laid out like the package, on stand-in test files.
    const root = mkdtempSync(join(tmpdir(), 'private-home-'));
    const cwd = join(root, 'packages', 'qaren-core');
    const bin = join(root, 'bin');
    const reports = join(root, 'reports');
    const home = join(root, 'home', '.qaren');
    for (const path of [join(cwd, 'test'), bin, reports, home])
      mkdirSync(path, { recursive: true });
    symlinkSync(resolve(core, '../../scripts'), join(root, 'scripts'));
    symlinkSync(join(core, 'test/helpers'), join(cwd, 'test/helpers'));
    symlinkSync(process.execPath, join(bin, 'node'));
    writeFileSync(join(bin, 'yarn'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    writeFileSync(join(cwd, 'package.json'), '{"type":"module"}');
    const files = [...script.matchAll(/test\/[\w./*-]+\.test\.[jt]s/g)].map(([pattern]) =>
      join(cwd, pattern.replaceAll('**', 'nested').replaceAll('*', 'stand-in')),
    );
    for (const file of files) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, fixture);
    }

    const env: Record<string, string | undefined> = {
      ...process.env,
      HOME: join(root, 'home'),
      QAREN_HOME: home,
      REPORTS: reports,
      PATH: `${bin}:${process.env.PATH}`,
    };
    for (const key of ['NODE_TEST_CONTEXT', 'NODE_V8_COVERAGE', 'UNIT_TEST_SHARD']) delete env[key];
    const save = `const core = await import(${JSON.stringify(wrapper)});
      core.setActiveSession(${JSON.stringify(personal)});`;
    const saved = spawnSync(process.execPath, ['--input-type=module', '-e', save], { cwd, env });
    assert.equal(saved.status, 0, String(saved.stderr));
    const state = join(home, 'state');
    const [session] = readdirSync(state);
    assert.ok(session);

    const run = spawnSync('sh', ['-c', script], { cwd, env, encoding: 'utf8' });

    assert.equal(run.status, 0, run.stdout + run.stderr);
    const seen = readdirSync(reports).map(
      (file) =>
        JSON.parse(readFileSync(join(reports, file), 'utf8')) as { found: unknown; home: string },
    );
    assert.ok(files.length >= 2);
    assert.deepEqual(
      seen.map(({ found }) => found),
      files.map(() => null),
    );
    assert.equal(new Set(seen.map((report) => report.home)).size, files.length);
    assert.deepEqual(
      seen.filter((report) => existsSync(report.home)),
      [],
    );
    assert.deepEqual(readdirSync(home), ['state']);
    assert.deepEqual(readdirSync(state), [session]);
    assert.deepEqual(JSON.parse(readFileSync(join(state, session), 'utf8')), personal);
  });
}
