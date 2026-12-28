// Gives this test process, and every process it starts, its own QaReN home, and removes that home
// when the process exits, whether its tests passed or failed. A process that a signal kills does
// not get that far.
//
// The core keeps the active device session in the QaReN home, in a file named after the working
// folder, and reads it as it loads. In a shared home, one test file's saved session changes what
// another test file does, and a test that clears the session deletes the developer's own.
//
// The package's test commands pass it to `node --test` with --import, and Node loads it again in
// the process of each test file. A test that builds a child's environment from scratch passes
// QAREN_HOME on: a child with neither QAREN_HOME nor HOME uses the account's own home folder.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'qaren-test-home-'));
process.env.QAREN_HOME = home;

// Never throws: an exception here would replace the process's exit code.
process.on('exit', () => {
  try {
    rmSync(home, { recursive: true, force: true });
  } catch (error) {
    console.error(`private-home: cannot remove ${home}: ${String(error)}`);
  }
});
