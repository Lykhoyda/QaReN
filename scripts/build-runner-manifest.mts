#!/usr/bin/env node
// Generates the offline SHA-256 and byte-length trust root for runner zips and an optional qaren tarball.
//
// Usage (CI, after building the zips):
//   node scripts/build-runner-manifest.mts \
//     --version 0.62.3 \
//     --ios path/to/qaren-ios-runner-0.62.3-sim.zip \
//     --android path/to/qaren-android-runner-0.62.3.zip \
//     --xcode-build-version 15.4 \
//     --qaren-darwin-arm64 path/to/qaren-0.62.3-darwin-arm64.tar.gz \
//     --out runner-manifest.json
//
// A source build (<release>-dev.<commit>) may also pass --qaren-linux-x64-gnu <tgz>, alone or beside
// the Apple silicon tarball. Releases carry no Linux row: the release verifier
// (scripts/runner-manifest-publication.mts) checks the exact platform set.
//
// An Android-only candidate (runner-artifacts.yml with include-ios false) passes
// --android-only-candidate --android <zip> and gets an empty iOS list.

import { createHash } from 'node:crypto';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';

export function hashAsset(filePath) {
  const buf = readFileSync(filePath);
  return {
    name: basename(filePath),
    sha256: createHash('sha256').update(buf).digest('hex'),
    bytes: statSync(filePath).size,
  };
}

export const QAREN_PLATFORMS = ['darwin-arm64'];
export const DEV_ONLY_QAREN_PLATFORMS = ['linux-x64-gnu'];
const DEV_VERSION_RE = /^\d+\.\d+\.\d+-dev\.[0-9a-f]+$/;

// A row vouches for the file it names, so the file must be this version's tarball for that platform;
// a Linux row is only ever a source build's.
export function checkQarenTarballs({ version, qarenTarballs = {} }) {
  for (const platform of [...QAREN_PLATFORMS, ...DEV_ONLY_QAREN_PLATFORMS]) {
    const path = qarenTarballs[platform];
    if (!path) continue;
    const expected = `qaren-${version}-${platform}.tar.gz`;
    if (basename(path) !== expected) {
      throw new Error(`--qaren-${platform} must name ${expected}, not ${basename(path)}`);
    }
    if (DEV_ONLY_QAREN_PLATFORMS.includes(platform) && !DEV_VERSION_RE.test(version)) {
      throw new Error(
        `--qaren-${platform} is for a <release>-dev.<commit> source build only; v${version} is a release`,
      );
    }
  }
}

export function assembleManifest({
  version,
  xcodeBuildVersion,
  iosZip,
  androidZip,
  qarenTarballs = {},
}) {
  const manifest = { version, assets: { ios: [], android: [] } };
  if (xcodeBuildVersion) manifest.xcodeBuildVersion = xcodeBuildVersion;
  if (iosZip) manifest.assets.ios.push(hashAsset(iosZip));
  if (androidZip) manifest.assets.android.push(hashAsset(androidZip));
  checkQarenTarballs({ version, qarenTarballs });
  const qaren = {};
  for (const platform of [...QAREN_PLATFORMS, ...DEV_ONLY_QAREN_PLATFORMS]) {
    if (qarenTarballs[platform]) qaren[platform] = hashAsset(qarenTarballs[platform]);
  }
  if (Object.keys(qaren).length > 0) manifest.assets.qaren = qaren;
  return manifest;
}

// Runner zips come as the release pair; only an explicit Android-only candidate (a <release>-dev.<commit>
// version, which keeps building its iOS runner from source) lists Android without iOS.
export function checkRunnerInputs({ version, iosZip, androidZip, androidOnlyCandidate }) {
  if (androidOnlyCandidate) {
    if (iosZip || !androidZip || !/^\d+\.\d+\.\d+-dev\.[0-9a-f]+$/.test(version)) {
      throw new Error(
        '--android-only-candidate takes one Android zip, no iOS zip, and a <release>-dev.<commit> version',
      );
    }
  } else if (Boolean(iosZip) !== Boolean(androidZip)) {
    throw new Error(
      'runner zips come as the iOS and Android pair; an Android-only candidate says --android-only-candidate',
    );
  }
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--android-only-candidate') args['android-only-candidate'] = true;
    else if (a.startsWith('--')) args[a.slice(2)] = argv[++i];
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.version) {
    console.error(
      'usage: build-runner-manifest.mts --version <v> [--ios <zip> --android <zip> | --android-only-candidate --android <zip>] ' +
        '[--xcode-build-version <v>] [--qaren-darwin-arm64 <tgz>] [--qaren-linux-x64-gnu <tgz>] ' +
        '[--out <path>]',
    );
    process.exit(1);
  }
  checkRunnerInputs({
    version: args.version,
    iosZip: args.ios,
    androidZip: args.android,
    androidOnlyCandidate: args['android-only-candidate'] === true,
  });
  const manifest = assembleManifest({
    version: args.version,
    xcodeBuildVersion: args['xcode-build-version'],
    iosZip: args.ios,
    androidZip: args.android,
    qarenTarballs: Object.fromEntries(
      [...QAREN_PLATFORMS, ...DEV_ONLY_QAREN_PLATFORMS].map((platform) => [
        platform,
        args[`qaren-${platform}`],
      ]),
    ),
  });
  const out = args.out ?? 'runner-manifest.json';
  writeFileSync(out, JSON.stringify(manifest, null, 2) + '\n');
  console.log(
    `wrote ${out} (ios: ${manifest.assets.ios.length}, android: ${manifest.assets.android.length}, ` +
      `qaren: ${Object.keys(manifest.assets.qaren ?? {}).length})`,
  );
}

// Run main only when executed directly, so tests can import the pure helpers.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main();
}
