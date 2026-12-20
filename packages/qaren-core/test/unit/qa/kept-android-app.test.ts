// Source: the request to continue an Android check on the app the previous check left running, with its
// in-memory state. On Android, turning Fast Refresh off reloads the JavaScript in the same process, and so does any
// bundle the kept app asks this run's new Metro for.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { clearDevOverlays, recoverDevOverlays } from '../../../dist/handlers/dev-settings.js';
import { keptAppReload } from '../../../dist/qa/admission.js';
import { okResult } from '../../../dist/utils.js';

for (const recovery of [false, true]) {
  test(`${
    recovery ? 'recovery' : 'admission'
  } leaves Fast Refresh alone only on a kept Android app`, async () => {
    for (const keptRuntime of [undefined, true] as const) {
      const sent: string[] = [];
      const deps = {
        platform: 'android' as const,
        deadline: performance.now() + 60_000,
        devSettings: async ({ action }: { action: string }) => {
          sent.push(action);
          return okResult({ executed: true });
        },
        observeDevOverlay: async () => ({ state: 'clear', front: 'app' }) as const,
        log() {},
        ...(keptRuntime ? { keptRuntime } : {}),
      };
      await (recovery ? recoverDevOverlays(deps) : clearDevOverlays(deps));
      assert.equal(sent.includes('disableFastRefresh'), !keptRuntime, JSON.stringify(sent));
      assert.ok(sent.includes('hideDevMenuFab'), JSON.stringify(sent));
    }
  });
}

test('a kept Android app that asked this run’s Metro for any bundle is refused as reloaded', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'qaren-kept-app-'));
  try {
    const counted = join(scratch, 'metro.bundle-requests');
    writeFileSync(counted, '0\n');
    assert.equal(keptAppReload(counted), undefined);
    writeFileSync(counted, '1\n');
    assert.match(keptAppReload(counted)!, /before step 1.*\(app_reloaded\)$/);
    rmSync(counted);
    assert.match(keptAppReload(counted)!, /\(app_reload_unknown\)$/);
    assert.match(keptAppReload(undefined)!, /\(app_reload_unknown\)$/);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
