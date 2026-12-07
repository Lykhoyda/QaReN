#!/usr/bin/env node
// The Android runner producer/consumer handoff (.github/workflows/runner-artifacts.yml).
//
// build-android retains one flat ZIP of the two runner APKs and android-runner-sidecar.json in one
// Actions artifact. Every consumer (the tarball packer, a release promoting a candidate pair) reads
// the APK bytes only through readAndroidRunnerZip and checks them against the sidecar.
//
// Usage (CI):
//   node scripts/android-runner-handoff.ts write --zip <zip> --run-id <id> --commit <sha> \
//     --tree <sha> --producer <blob> --version <v> --signer-sha256 <hex> --out <sidecar.json> \
//     [--promoted-from <run-id>]
//   node scripts/android-runner-handoff.ts verify --sidecar <json> --zip <zip> --tree <sha> \
//     --producer <blob> [--run-id <id>] [--commit <sha>] [--version <v>] [--zip-sha256 <hex> --zip-bytes <n>]
//   node scripts/android-runner-handoff.ts extract --sidecar <json> --zip <zip> --tree <sha> \
//     --producer <blob> --run-id <id> --commit <sha> --out-dir <dir>
//
// --tree is the commit's packages/qaren-android-runner tree and --producer its
// .github/workflows/runner-artifacts.yml blob: together they name the build's inputs.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ANDROID_RUNNER_APK_NAMES = ['app-debug.apk', 'app-debug-androidTest.apk'] as const;
export const ANDROID_RUNNER_APK_MAX_BYTES = 64 * 1024 * 1024;
export const SIDECAR_SCHEMA = 'qaren-android-runner-sidecar/1';
// The distribution test manifest (-PqarenRunnerDistribution=true) and ordinary debug signing.
export const DISTRIBUTION_PROFILE = 'distribution';
export const DEBUG_SIGNING = 'debug';

const SHA = /^[0-9a-f]{40}$/;
const DIGEST = /^[0-9a-f]{64}$/;

export interface HandoffFile {
  name: string;
  sha256: string;
  bytes: number;
}

export interface AndroidRunnerSidecar {
  schema: typeof SIDECAR_SCHEMA;
  runId: string;
  sourceCommit: string;
  androidTree: string;
  producerWorkflow: string;
  version: string;
  profile: typeof DISTRIBUTION_PROFILE;
  signing: typeof DEBUG_SIGNING;
  signerSha256: string;
  zip: HandoffFile;
  apks: [HandoffFile, HandoffFile];
  promotedFrom?: string;
}

export interface RunnerApk extends HandoffFile {
  data: Buffer;
}

const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex');

export function androidRunnerZipName(version: string): string {
  return `qaren-android-runner-${version}.zip`;
}

const ZIP_MAX_BYTES = 2 * ANDROID_RUNNER_APK_MAX_BYTES + 1024 * 1024;

// The archive's bytes, read once and only from a bounded regular file.
export function readBoundedZip(zip: string): Buffer {
  const stat = lstatSync(zip);
  if (!stat.isFile() || stat.size > ZIP_MAX_BYTES) {
    throw new Error(`${basename(zip)} is not a bounded regular file`);
  }
  const data = readFileSync(zip);
  if (data.length > ZIP_MAX_BYTES) throw new Error(`${basename(zip)} grew past its bound`);
  return data;
}

// Exactly the two flat APK entries of one archive snapshot, each read whole and bounded.
export function readAndroidRunnerZip(
  zip: string,
  data = readBoundedZip(zip),
): [RunnerApk, RunnerApk] {
  const dir = mkdtempSync(join(tmpdir(), 'qaren-android-runner-zip-'));
  try {
    const snapshot = join(dir, 'snapshot.zip');
    writeFileSync(snapshot, data);
    return readSnapshot(basename(zip), snapshot);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function readSnapshot(label: string, zip: string): [RunnerApk, RunnerApk] {
  const entries = execFileSync('unzip', ['-Z1', zip], { encoding: 'utf8' })
    .split('\n')
    .filter(Boolean);
  if (
    entries.length !== ANDROID_RUNNER_APK_NAMES.length ||
    !ANDROID_RUNNER_APK_NAMES.every((name) => entries.includes(name))
  ) {
    throw new Error(`${label} must hold exactly the two flat runner APK entries`);
  }
  const apks = ANDROID_RUNNER_APK_NAMES.map((name) => {
    const data = execFileSync('unzip', ['-p', zip, name], {
      maxBuffer: ANDROID_RUNNER_APK_MAX_BYTES,
    });
    if (data.length === 0) throw new Error(`${label} holds an empty ${name}`);
    return { name, data, sha256: digest(data), bytes: data.length };
  });
  return [apks[0], apks[1]];
}

function identityOf(name: string, data: Buffer): HandoffFile {
  return { name, sha256: digest(data), bytes: data.length };
}

export function writeSidecar(opts: {
  zip: string;
  runId: string;
  commit: string;
  tree: string;
  producer: string;
  version: string;
  signerSha256: string;
  promotedFrom?: string;
}): AndroidRunnerSidecar {
  if (!/^\d+$/.test(opts.runId)) throw new Error('the run id must be numeric');
  if (!SHA.test(opts.commit) || !SHA.test(opts.tree) || !SHA.test(opts.producer)) {
    throw new Error('the source commit, Android tree and producer workflow must be full SHAs');
  }
  if (!DIGEST.test(opts.signerSha256)) throw new Error('the signer fingerprint must be SHA-256');
  if (basename(opts.zip) !== androidRunnerZipName(opts.version)) {
    throw new Error(`the ZIP must be named ${androidRunnerZipName(opts.version)}`);
  }
  const data = readBoundedZip(opts.zip);
  const apks = readAndroidRunnerZip(opts.zip, data).map(({ name, sha256, bytes }) => ({
    name,
    sha256,
    bytes,
  }));
  return {
    schema: SIDECAR_SCHEMA,
    runId: opts.runId,
    sourceCommit: opts.commit,
    androidTree: opts.tree,
    producerWorkflow: opts.producer,
    version: opts.version,
    profile: DISTRIBUTION_PROFILE,
    signing: DEBUG_SIGNING,
    signerSha256: opts.signerSha256,
    zip: identityOf(basename(opts.zip), data),
    apks: [apks[0], apks[1]],
    ...(opts.promotedFrom ? { promotedFrom: opts.promotedFrom } : {}),
  };
}

export interface HandoffExpectation {
  tree: string;
  producer: string;
  runId?: string;
  commit?: string;
  version?: string;
  zipSha256?: string;
  zipBytes?: number;
}

// The consumer side: the sidecar, the ZIP and the producer's own outputs must name one pair.
export function verifyHandoff(
  sidecarText: string,
  zip: string,
  expect: HandoffExpectation,
): { sidecar: AndroidRunnerSidecar; apks: [RunnerApk, RunnerApk] } {
  const sidecar = JSON.parse(sidecarText) as AndroidRunnerSidecar;
  const refuse = (what: string) => {
    throw new Error(`Android runner handoff refused: ${what}`);
  };
  if (sidecar.schema !== SIDECAR_SCHEMA) refuse('unknown sidecar schema');
  if (
    typeof sidecar.runId !== 'string' ||
    !/^\d+$/.test(sidecar.runId) ||
    typeof sidecar.sourceCommit !== 'string' ||
    !SHA.test(sidecar.sourceCommit) ||
    typeof sidecar.androidTree !== 'string' ||
    !SHA.test(sidecar.androidTree) ||
    typeof sidecar.producerWorkflow !== 'string' ||
    !SHA.test(sidecar.producerWorkflow) ||
    typeof sidecar.version !== 'string' ||
    typeof sidecar.zip !== 'object' ||
    sidecar.zip === null
  ) {
    refuse('the sidecar does not name its producer run, commit, tree, workflow, version and ZIP');
  }
  if (sidecar.profile !== DISTRIBUTION_PROFILE) refuse('the APKs are not the distribution profile');
  if (sidecar.signing !== DEBUG_SIGNING) refuse(`signing mode ${String(sidecar.signing)}`);
  if (typeof sidecar.signerSha256 !== 'string' || !DIGEST.test(sidecar.signerSha256)) {
    refuse('no signer fingerprint');
  }
  if (sidecar.androidTree !== expect.tree) refuse('the Android runner tree differs');
  if (sidecar.producerWorkflow !== expect.producer)
    refuse('another producer workflow built the APKs');
  if (expect.runId !== undefined && sidecar.runId !== expect.runId) refuse('another producer run');
  if (expect.commit !== undefined && sidecar.sourceCommit !== expect.commit) {
    refuse('another source commit');
  }
  if (expect.version !== undefined && sidecar.version !== expect.version) refuse('another version');
  if (
    basename(zip) !== androidRunnerZipName(sidecar.version) ||
    sidecar.zip?.name !== basename(zip)
  ) {
    refuse('the ZIP name does not match the sidecar version');
  }
  const data = readBoundedZip(zip);
  const zipFile = identityOf(basename(zip), data);
  if (zipFile.sha256 !== sidecar.zip.sha256 || zipFile.bytes !== sidecar.zip.bytes) {
    refuse('the ZIP bytes differ from the sidecar');
  }
  if (
    (expect.zipSha256 !== undefined && expect.zipSha256 !== zipFile.sha256) ||
    (expect.zipBytes !== undefined && expect.zipBytes !== zipFile.bytes)
  ) {
    refuse('the ZIP bytes differ from the producer outputs');
  }
  const apks = readAndroidRunnerZip(zip, data);
  if (
    !Array.isArray(sidecar.apks) ||
    sidecar.apks.length !== 2 ||
    apks.some(
      (apk, i) =>
        sidecar.apks[i]?.name !== apk.name ||
        sidecar.apks[i]?.sha256 !== apk.sha256 ||
        sidecar.apks[i]?.bytes !== apk.bytes,
    )
  ) {
    refuse('the APK bytes differ from the sidecar');
  }
  return { sidecar, apks };
}

const FLAGS = new Set([
  'zip',
  'sidecar',
  'run-id',
  'commit',
  'tree',
  'producer',
  'version',
  'signer-sha256',
  'out',
  'out-dir',
  'promoted-from',
  'zip-sha256',
  'zip-bytes',
]);

// Every flag takes a value; an unknown or valueless flag never silently drops a check.
export function parseArgs(argv: string[]): Record<string, string> {
  const args: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i].startsWith('--') ? argv[i].slice(2) : '';
    const value = argv[i + 1];
    if (!FLAGS.has(flag) || value === undefined || value === '' || value.startsWith('--')) {
      throw new Error(`unknown flag or missing value: ${argv[i]}`);
    }
    args[flag] = value;
    i++;
  }
  return args;
}

function expectation(args: Record<string, string>): HandoffExpectation {
  return {
    tree: args.tree,
    producer: args.producer,
    runId: args['run-id'],
    commit: args.commit,
    version: args.version,
    zipSha256: args['zip-sha256'],
    zipBytes: args['zip-bytes'] === undefined ? undefined : Number(args['zip-bytes']),
  };
}

function main(): void {
  const [verb, ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);
  if (verb === 'write') {
    const sidecar = writeSidecar({
      zip: resolve(args.zip),
      runId: args['run-id'],
      commit: args.commit,
      tree: args.tree,
      producer: args.producer,
      version: args.version,
      signerSha256: args['signer-sha256'],
      promotedFrom: args['promoted-from'],
    });
    writeFileSync(args.out, JSON.stringify(sidecar, null, 2) + '\n');
    console.log(`wrote ${args.out}`);
  } else if (verb === 'verify' || verb === 'extract') {
    if (!args.tree || !args.producer || !args.sidecar || !args.zip) {
      throw new Error('--sidecar, --zip, --tree and --producer are required');
    }
    if (verb === 'extract' && (!args['run-id'] || !args.commit || !args['out-dir'])) {
      throw new Error('extract needs the exact producer --run-id, its --commit and an --out-dir');
    }
    const { sidecar, apks } = verifyHandoff(
      readFileSync(args.sidecar, 'utf8'),
      resolve(args.zip),
      expectation(args),
    );
    if (verb === 'extract') {
      for (const apk of apks) writeFileSync(join(args['out-dir'], apk.name), apk.data);
    }
    console.log(
      `verified ${sidecar.zip.name} from run ${sidecar.runId} (${apks.map((a) => `${a.name} ${a.sha256}`).join(', ')})`,
    );
  } else {
    console.error('usage: android-runner-handoff.ts write|verify|extract ...');
    process.exit(2);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main();
}
