import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { TestContext } from 'node:test';

// A script on PATH in place of a real program. It writes only into its own folder: when that folder is a link or holds
// one, whatever its name, it stops with exit 97 before its body runs.
export function standIn(program: string, body: string): void {
  const dir = dirname(program);
  const guard = `shopt -s dotglob
[ "$(cd -P -- '${dir}' && pwd -P)" = '${dir}' ] || exit 97
for entry in '${dir}'/*; do [ ! -L "$entry" ] || exit 97; done`;
  writeFileSync(program, `#!/bin/bash\n${guard}\n${body}\n`, { mode: 0o755 });
}

// `args` must make the stand-in write `file`. Without the guard a second temporary folder receives it: through a link
// to a file there when the stand-in redirects into it, through a link to the folder when it moves a file onto it.
export function refusesAnotherFolder(
  t: TestContext,
  program: string,
  args: string[],
  file: string,
): void {
  const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), 'qaren-stand-in-elsewhere-')));
  t.after(() => rmSync(elsewhere, { recursive: true, force: true }));
  for (const target of [join(elsewhere, 'written'), elsewhere]) {
    symlinkSync(target, file);
    const { status } = spawnSync(program, args);
    rmSync(file);
    assert.deepEqual([status, readdirSync(elsewhere)], [97, []], `${program} ${args}`);
  }
}
