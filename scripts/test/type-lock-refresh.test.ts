import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

const repoRoot = resolve(import.meta.dirname, '..', '..');

type Semver = readonly [number, number, number];

function parseSemver(version: string): Semver {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  assert.ok(match, `expected exact major.minor.patch version, got ${version}`);
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareSemver(a: Semver, b: Semver): number {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) {
      return a[i] - b[i];
    }
  }
  return 0;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function readYarnVersion(lockText: string, descriptor: string): string {
  const pattern = new RegExp(`^"${escapeRegExp(descriptor)}":\\n  version: ([^\\n]+)$`, 'm');
  const match = pattern.exec(lockText);
  assert.ok(match, `missing yarn.lock entry for ${descriptor}`);
  return match[1].trim();
}

function readBunVersion(lockText: string, packageName: string): string {
  const pattern = new RegExp(
    `^\\s*"${escapeRegExp(packageName)}":\\s*\\["${escapeRegExp(packageName)}@([^"]+)"`,
    'm',
  );
  const match = pattern.exec(lockText);
  assert.ok(match, `missing apps/docs-site/bun.lock entry for ${packageName}`);
  return match[1].trim();
}

function readNpmVersion(lockPath: string, packageKey: string): string {
  const parsed = JSON.parse(readFileSync(lockPath, 'utf8')) as {
    packages?: Record<string, { version?: string }>;
  };
  const version = parsed.packages?.[packageKey]?.version;
  assert.ok(version, `missing ${packageKey} version in ${lockPath}`);
  return version;
}

test('@types/node 24.x lock resolutions are aligned across Yarn and Bun at >= 24.19.5 while 12.x stays pinned', () => {
  const yarnLock = readFileSync(resolve(repoRoot, 'yarn.lock'), 'utf8');
  const bunLock = readFileSync(resolve(repoRoot, 'apps/docs-site/bun.lock'), 'utf8');

  const yarnNode24 = readYarnVersion(yarnLock, '@types/node@npm:^24.19.2');
  const bunNode24 = readBunVersion(bunLock, '@types/node');
  const yarnNode12 = readYarnVersion(yarnLock, '@types/node@npm:^12.7.1');

  assert.equal(yarnNode24, bunNode24, 'Yarn and Bun @types/node 24.x lock resolutions must match');
  const parsed24 = parseSemver(yarnNode24);
  assert.ok(
    compareSemver(parsed24, [24, 19, 5]) >= 0 && compareSemver(parsed24, [25, 0, 0]) < 0,
    `expected @types/node 24.x in [24.19.5, 25.0.0), got ${yarnNode24}`,
  );

  const parsed12 = parseSemver(yarnNode12);
  assert.equal(
    parsed12[0],
    12,
    `expected unrelated @types/node 12.x line to stay on 12.x, got ${yarnNode12}`,
  );
});

test('@types/react 19.x lock resolutions are aligned across Yarn, Bun, and Observe npm at >= 19.3.4', () => {
  const yarnLock = readFileSync(resolve(repoRoot, 'yarn.lock'), 'utf8');
  const bunLock = readFileSync(resolve(repoRoot, 'apps/docs-site/bun.lock'), 'utf8');
  const observeLockPath = resolve(repoRoot, 'packages/qaren-cli/observe/package-lock.json');

  const yarnReact = readYarnVersion(yarnLock, '@types/react@npm:^19');
  const bunReact = readBunVersion(bunLock, '@types/react');
  const observeReact = readNpmVersion(observeLockPath, 'node_modules/@types/react');

  assert.equal(yarnReact, bunReact, 'Yarn and Bun @types/react lock resolutions must match');
  assert.equal(
    yarnReact,
    observeReact,
    'Yarn and Observe npm @types/react lock resolutions must match',
  );

  const parsed = parseSemver(yarnReact);
  assert.ok(
    compareSemver(parsed, [19, 3, 4]) >= 0 && compareSemver(parsed, [20, 0, 0]) < 0,
    `expected @types/react 19.x in [19.3.4, 20.0.0), got ${yarnReact}`,
  );
});
