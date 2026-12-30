// Intent: the tools that stand in for real ones write only in their test's own folder, wherever the
// paths they are given lead.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { head, Mac } from './harness.ts';

for (const [what, link] of [
  ['its run folder', 'home'],
  ['the driver it leaves', 'driver'],
] as const) {
  test(`a stand-in stops when ${what} leads to another folder`, (t) => {
    const mac = new Mac(t);
    const elsewhere = mkdtempSync(join(tmpdir(), 'qaren-station-elsewhere-'));
    t.after(() => rmSync(elsewhere, { recursive: true, force: true }));
    if (link === 'home') rmdirSync(join(mac.root, link));
    // For the driver a link to a file that is not there yet, which a write would create.
    symlinkSync(link === 'home' ? elsewhere : join(elsewhere, 'driver'), join(mac.root, link));
    mac.behave(12, { hold: 'walk' });
    mac.label(12, head('a'));
    const device = '00000000-0000-4000-8000-000000000001';
    const answer = spawnSync(
      join(mac.root, 'bin/qaren'),
      ['pr', '12', '--commit', head('a'), '--plan-file', 'plan.md', '--device', device],
      {
        env: { STATION_TEST_WORLD: mac.root, QAREN_HOME: join(mac.root, 'home') },
        encoding: 'utf8',
        timeout: 60_000,
      },
    );
    assert.deepEqual(readdirSync(elsewhere), []);
    assert.equal(answer.status, 1);
    assert.match(answer.stderr, / is outside /);
  });
}
