import '../helpers/private-tmp.ts';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { nodeStandIn } from '../helpers/node-stand-in.ts';

// Contributors run these tests with a Node unpacked under a folder whose path holds a space, such
// as macOS's Application Support folder; stand-ins written with `#!<Node path>` then never started.
test('a Node stand-in starts through a Node path holding a space and keeps its arguments', async () => {
  const root = await mkdtemp(join(tmpdir(), 'qaren-node-stand-in-'));
  try {
    const nodeFolder = join(root, 'Application Support', 'node-v24');
    await mkdir(nodeFolder, { recursive: true });
    const node = join(nodeFolder, 'node');
    await symlink(process.execPath, node);
    const binFolder = join(root, 'fixture bin');
    await mkdir(binFolder);
    const standIn = join(binFolder, 'adb');
    await writeFile(
      standIn,
      nodeStandIn(
        `process.stdout.write(JSON.stringify({ argv0: process.argv0, argv: process.argv.slice(1) }));\n`,
        node,
      ),
      { mode: 0o700 },
    );
    const { stdout } = await promisify(execFile)(standIn, ['-s', 'emulator 5554', '$HOME']);
    assert.deepEqual(JSON.parse(stdout), {
      argv0: node,
      argv: [standIn, '-s', 'emulator 5554', '$HOME'],
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
