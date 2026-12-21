// The maintenance command reports the installed runner as pinned only when every
// file in it matches the pinned archive.
import '../helpers/private-tmp.ts';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { payloadMatchesPinnedArchive } from '../../dist/domain/engine-pin.js';

function installedRunner(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'pinned-payload-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const packed = join(dir, 'packed', 'maestro-runner');
  mkdirSync(join(packed, 'bin'), { recursive: true });
  writeFileSync(join(packed, 'bin', 'maestro-runner'), 'runner bytes');
  writeFileSync(join(packed, 'plain.txt'), 'data');
  symlinkSync('plain.txt', join(packed, 'link.txt'));
  const tarball = join(dir, 'runner.tar.gz');
  const tar = spawnSync('tar', ['-czf', tarball, '-C', join(dir, 'packed'), 'maestro-runner'], {
    encoding: 'utf8',
    env: { ...process.env, COPYFILE_DISABLE: '1' },
  });
  assert.equal(tar.status, 0, tar.stderr);
  const root = join(dir, 'installed');
  cpSync(packed, root, { recursive: true, verbatimSymlinks: true });
  cpSync(tarball, join(root, '.payload.tar.gz'));
  const archive = readFileSync(tarball);
  const sha256 = createHash('sha256').update(archive).digest('hex');
  return {
    root,
    matches: (expected = sha256) => payloadMatchesPinnedArchive(root, archive, expected),
  };
}

test('an installed runner that equals the pinned archive matches', (t) => {
  assert.equal(installedRunner(t).matches(), true);
});

test('an archive other than the pinned one never matches', (t) => {
  assert.equal(installedRunner(t).matches('f'.repeat(64)), false);
});

const CHANGES: ReadonlyArray<[string, (root: string) => void]> = [
  ['changed file', (root) => writeFileSync(join(root, 'plain.txt'), 'other')],
  ['missing file', (root) => rmSync(join(root, 'plain.txt'))],
  ['added file', (root) => writeFileSync(join(root, 'bin', 'extra'), 'extra')],
  [
    'redirected link',
    (root) => {
      rmSync(join(root, 'link.txt'));
      symlinkSync('bin/maestro-runner', join(root, 'link.txt'));
    },
  ],
];

for (const [name, change] of CHANGES) {
  test(`an installed runner does not match with one ${name}`, (t) => {
    const runner = installedRunner(t);
    change(runner.root);
    assert.equal(runner.matches(), false);
  });
}
