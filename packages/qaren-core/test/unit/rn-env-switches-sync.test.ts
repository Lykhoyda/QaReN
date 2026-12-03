// The core inherits the shell environment and still reads a closed set of `RN_*` switches. Each
// one is a documented 2.0 setting, a name `qaren doctor` tells the user to unset, or a named
// exception below. This test reads source text only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const CORE_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const REPO_ROOT = join(CORE_ROOT, '..', '..');
const CORE_SRC = join(CORE_ROOT, 'src');
const DOCTOR = readFileSync(
  join(CORE_ROOT, '..', 'qaren-cli', 'src', 'commands', 'doctor.rs'),
  'utf8',
);
const READMES = [
  readFileSync(join(REPO_ROOT, 'README.md'), 'utf8'),
  readFileSync(join(CORE_ROOT, '..', 'qaren-cli', 'README.md'), 'utf8'),
].join('\n');

const DOCUMENTED = [
  'RN_FAST_RUNNER_READY_TIMEOUT_MS',
  'RN_KEYBOARD_GUARD',
  'RN_RUNNER_BUILD',
  'RN_SETTLE',
];

const EXCEPTIONS = new Map([
  [
    'TEST_RUNNER_RN_FAST_RUNNER_TEST_FAULT',
    'the xcodebuild launch spelling of RN_FAST_RUNNER_TEST_FAULT, which doctor lists; only a ' +
      'runner compiled with the RN_FAST_RUNNER_TEST_FAULTS condition by the native test suite ' +
      'acts on it, and released and local runner builds are not',
  ],
]);

// Every name with an `RN_` word that core source reads as `env.NAME` or `env['NAME']`.
function coreSwitches(): string[] {
  const names = new Set<string>();
  for (const file of readdirSync(CORE_SRC, { recursive: true, encoding: 'utf8' })) {
    if (!file.endsWith('.ts')) continue;
    const src = readFileSync(join(CORE_SRC, file), 'utf8');
    for (const m of src.matchAll(/\benv(?:\.|\[['"`])((?:[A-Z0-9]+_)*RN_[A-Z0-9_]+)/g)) {
      names.add(m[1]);
    }
  }
  return [...names].filter((name) => !name.startsWith('QAREN_')).sort();
}

function doctorNames(): Set<string> {
  const body = DOCTOR.match(/const ENV_NAMES: \[&str; \d+\] = \[([^\]]*)\];/);
  assert.ok(body, 'doctor.rs must declare ENV_NAMES');
  return new Set([...body[1].matchAll(/"([A-Z0-9_]+)"/g)].map((m) => m[1]));
}

test('every RN_* switch the core reads is documented, warned about by qaren doctor, or a named exception', () => {
  const doctor = doctorNames();
  const switches = coreSwitches();
  assert.ok(switches.length >= 10, 'the core switch reads must be found');
  assert.deepEqual(
    switches.filter(
      (name) => !doctor.has(name) && !DOCUMENTED.includes(name) && !EXCEPTIONS.has(name),
    ),
    [],
  );
});

test('documented settings and exceptions are still read, and doctor does not tell the user to unset them', () => {
  const doctor = doctorNames();
  const switches = coreSwitches();
  for (const name of [...DOCUMENTED, ...EXCEPTIONS.keys()]) {
    assert.ok(switches.includes(name), `${name} is no longer read; drop it from this test`);
    assert.ok(!doctor.has(name), `doctor must not list ${name}`);
  }
  for (const name of DOCUMENTED) {
    assert.ok(READMES.includes(name), `${name} must be described in a README`);
  }
});
