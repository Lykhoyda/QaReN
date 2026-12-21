// Bug: an unreadable .qaren/config.json must read as no config, never as a crash.
import '../helpers/private-tmp.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { readRnAgentConfig } from '../../dist/project-config.js';

test('readRnAgentConfig: a config file that is not JSON reads as no config', () => {
  const root = mkdtempSync(join(tmpdir(), 'qaren-config-'));
  mkdirSync(join(root, '.qaren'));
  writeFileSync(join(root, '.qaren', 'config.json'), '{ not json');
  assert.equal(readRnAgentConfig(root), null);
});
