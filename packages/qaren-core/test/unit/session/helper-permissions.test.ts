import '../../helpers/private-tmp.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Intent: a source build made under umask 002, a common Linux default, saves and replays blocks.
// Such a build gives files group write unless it clears it, and a group-writable helper is refused.

const CORE = fileURLToPath(new URL('../../../', import.meta.url));
const BLOCK = '# id: sign-in\nappId: com.example.app\n---\n- tapOn:\n    id: login_submit\n';
const linux = process.platform === 'linux' && ['x64', 'arm64'].includes(process.arch);

async function builtUnderUmask002() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'qaren-umask-build-')));
  const builtHelpers = join(CORE, 'dist', 'native');
  cpSync(join(CORE, 'package.json'), join(root, 'package.json'));
  cpSync(join(CORE, 'native'), join(root, 'native'), { recursive: true });
  cpSync(join(CORE, 'dist'), join(root, 'dist'), {
    recursive: true,
    filter: (path) => path !== builtHelpers,
  });
  symlinkSync(join(CORE, '..', '..', 'node_modules'), join(root, 'node_modules'));
  // The chmod gives the sources the modes a checkout under umask 002 has, whatever this one has.
  execFileSync(
    '/bin/sh',
    ['-c', 'umask 002 && chmod -R g+w native && exec "$0" --run build:native', process.execPath],
    { cwd: root, stdio: 'pipe' },
  );
  const { loadBlock, writeBlock } = await import(
    pathToFileURL(join(root, 'dist', 'qa', 'blocks.js')).href
  );
  const app = join(root, 'app');
  mkdirSync(join(app, '.qaren', 'actions'), { recursive: true });
  return { root, app, loadBlock, writeBlock };
}

test(
  'a core built under umask 002 saves a block and reads it back',
  { skip: !linux && process.platform !== 'darwin' },
  async () => {
    const { app, loadBlock, writeBlock } = await builtUnderUmask002();

    assert.equal(writeBlock(app, 'sign-in', BLOCK), 'written');
    assert.equal(loadBlock(app, 'sign-in'), BLOCK);
  },
);

test(
  'a group-writable Linux helper names the file and a command that makes the next save work',
  { skip: !linux },
  async () => {
    const { root, app, writeBlock } = await builtUnderUmask002();
    const helper = join(root, 'dist', 'native', `linux-conditional-publication-${process.arch}`);
    chmodSync(helper, 0o775);

    let reason = '';
    try {
      writeBlock(app, 'sign-in', BLOCK);
    } catch (error) {
      reason = (error as Error).message;
    }
    const command = `chmod go-w '${helper}'`;
    assert.equal(
      reason,
      `QaReN's file helper is writable by group or others (mode 775), so QaReN does not run it. Run ${command} and check again.`,
    );
    assert.equal(existsSync(join(app, '.qaren', 'actions', 'sign-in.yaml')), false);

    execFileSync('/bin/sh', ['-c', command]);
    assert.equal(writeBlock(app, 'sign-in', BLOCK), 'written');
  },
);
