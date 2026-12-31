import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { TestContext } from 'node:test';

// A script on PATH in place of a real program. It writes only into its own folder: when that folder or one of the
// files it writes is a link, it stops with exit 97 before its body runs.
export function standIn(program: string, writes: string[], body: string): void {
  const dir = dirname(program);
  const own = [`[ "$(cd -P -- '${dir}' && pwd -P)" = '${dir}' ]`];
  const guard = [...own, ...writes.map((file) => `[ ! -L '${file}' ]`)].join(' && ');
  writeFileSync(program, `#!/bin/bash\n${guard} || exit 97\n${body}\n`, { mode: 0o755 });
}

// `args` must make the stand-in write `file`, which a second temporary folder receives if the guard fails.
export function refusesAnotherFolder(
  t: TestContext,
  program: string,
  args: string[],
  file: string,
): void {
  const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), 'qaren-stand-in-elsewhere-')));
  t.after(() => rmSync(elsewhere, { recursive: true, force: true }));
  symlinkSync(join(elsewhere, 'written'), file);
  const { status } = spawnSync(program, args);
  const written = existsSync(join(elsewhere, 'written'));
  rmSync(file);
  assert.deepEqual({ status, written }, { status: 97, written: false }, `${program} ${args}`);
}
