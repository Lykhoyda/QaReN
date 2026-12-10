#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const source = `#import <CoreGraphics/CoreGraphics.h>
#import <Foundation/Foundation.h>
#import <Vision/Vision.h>
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static long dimension(const char *arg) {
  char *end;
  errno = 0;
  long value = strtol(arg, &end, 10);
  return !errno && end != arg && !*end && value > 0 && value <= 8192 ? value : 0;
}

int main(int argc, const char *argv[]) {
  @autoreleasepool {
    BOOL warm = argc == 2 && strcmp(argv[1], "--warm") == 0;
    if (!warm && argc != 3) return 64;
    long width = warm ? 96 : dimension(argv[1]);
    long height = warm ? 48 : dimension(argv[2]);
    if (!width || !height) return 64;

    size_t length = (size_t)width * height * 3;
    NSMutableData *rgb = [NSMutableData dataWithLength:length];
    if (!rgb || (!warm && (fread(rgb.mutableBytes, 1, length, stdin) != length ||
                          fgetc(stdin) != EOF || ferror(stdin)))) return 65;
    CGDataProviderRef provider = CGDataProviderCreateWithCFData((__bridge CFDataRef)rgb);
    CGColorSpaceRef space = CGColorSpaceCreateDeviceRGB();
    CGImageRef image = provider && space ?
      CGImageCreate(width, height, 8, 24, width * 3, space,
                    (CGBitmapInfo)kCGImageAlphaNone, provider, NULL, false, kCGRenderingIntentDefault) : NULL;
    if (space) CGColorSpaceRelease(space);
    if (provider) CGDataProviderRelease(provider);
    if (!image) return 65;

    VNRecognizeTextRequest *request = [[VNRecognizeTextRequest alloc] init];
    request.recognitionLevel = VNRequestTextRecognitionLevelAccurate;
    request.usesLanguageCorrection = NO;
    if (@available(macOS 13.0, *)) {
      request.automaticallyDetectsLanguage = YES;
    } else {
      request.recognitionLanguages = @[ @"de-DE", @"en-US" ];
    }
    VNImageRequestHandler *handler = [[VNImageRequestHandler alloc] initWithCGImage:image options:@{}];
    BOOL ok = [handler performRequests:@[ request ] error:NULL];
    CGImageRelease(image);
    if (!ok) return 70;
    if (warm) return 0;

    NSMutableArray *lines = [NSMutableArray array];
    for (VNRecognizedTextObservation *observation in request.results) {
      VNRecognizedText *top = [[observation topCandidates:1] firstObject];
      if (!top) continue;
      CGRect box = observation.boundingBox;
      [lines addObject:@{
        @"text": top.string,
        @"confidence": @(top.confidence),
        @"box": @[ @(box.origin.x), @(1 - CGRectGetMaxY(box)), @(box.size.width), @(box.size.height) ]
      }];
    }
    NSData *json = [NSJSONSerialization dataWithJSONObject:@{
      @"version": @1, @"revision": @(request.revision), @"lines": lines
    } options:0 error:NULL];
    if (!json || fwrite(json.bytes, 1, json.length, stdout) != json.length ||
        putchar('\\n') == EOF || fflush(stdout) == EOF) return 70;
    return 0;
  }
}
`;

const nativeDir = fileURLToPath(new URL('../packages/qaren-core/native/', import.meta.url));
const helperName = 'darwin-text-reader';
const output = join(nativeDir, helperName);
const manifestOutput = `${output}.json`;
const compiler = '/usr/bin/xcrun';
const compilerVersion = 'Apple clang version 21.0.0 (clang-2100.0.123.102)';
const sdkVersion = '26.4';
const compilerArguments = [
  '--sdk',
  'macosx',
  'clang',
  '-x',
  'objective-c',
  '-fobjc-arc',
  '<source>',
  '-Os',
  '-Wall',
  '-Wextra',
  '-Werror',
  '-arch',
  'arm64',
  '-arch',
  'x86_64',
  '-mmacosx-version-min=11.0',
  '-isysroot',
  '<sdk>',
  '-framework',
  'Foundation',
  '-framework',
  'Vision',
  '-framework',
  'CoreGraphics',
  '-o',
  '<output>',
];
const signer = '/usr/bin/codesign';
const signerArguments = ['--force', '--sign', '-', '--identifier', 'dev.qaren.text-reader'];
const sha256 = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const sourceSha256 = sha256(source);
const recipeSha256 = sha256(
  JSON.stringify({
    sourceSha256,
    compiler,
    compilerVersion,
    compilerArguments,
    sdkVersion,
    uuidScheme: 'sha256-recipe-cputype-v1',
    signer,
    signerArguments,
  }),
);

function commandOutput(command: string, args: string[], stream: 'stdout' | 'stderr' = 'stdout') {
  const result = spawnSync(command, args, { encoding: 'utf8' });
  if (result.error || result.status !== 0) {
    throw new Error(
      result.error?.message || result.stderr.trim() || `${command} exited with ${result.status}`,
    );
  }
  return result[stream].trim();
}

function cdhashes(path: string) {
  return ['arm64', 'x86_64'].map((arch) => {
    const details = commandOutput(
      signer,
      ['--display', '--verbose=4', '--arch', arch, path],
      'stderr',
    );
    const match = /^CDHash=([a-f0-9]{40})$/m.exec(details);
    if (!match || !/^Signature=adhoc$/m.test(details)) {
      throw new Error(`expected an ad-hoc signature for ${arch}`);
    }
    return match[1];
  });
}

function normalizeMachOUuids(path: string) {
  const binary = readFileSync(path);
  if (binary.readUInt32BE(0) !== 0xcafebabe || binary.readUInt32BE(4) !== 2) {
    throw new Error('expected two universal Mach-O slices');
  }
  for (let index = 0; index < 2; index++) {
    const sliceHeader = 8 + index * 20;
    const cpuType = binary.readUInt32BE(sliceHeader);
    const sliceStart = binary.readUInt32BE(sliceHeader + 8);
    const sliceEnd = sliceStart + binary.readUInt32BE(sliceHeader + 12);
    if (sliceEnd > binary.length || binary.readUInt32LE(sliceStart) !== 0xfeedfacf) {
      throw new Error('expected a 64-bit Mach-O slice');
    }
    const commandsEnd = sliceStart + 32 + binary.readUInt32LE(sliceStart + 20);
    if (commandsEnd > sliceEnd) throw new Error('invalid Mach-O load commands');
    let offset = sliceStart + 32;
    let uuidOffset: number | undefined;
    while (offset + 8 <= commandsEnd) {
      const command = binary.readUInt32LE(offset);
      const size = binary.readUInt32LE(offset + 4);
      if (size < 8 || offset + size > commandsEnd) throw new Error('invalid Mach-O load command');
      if (command === 0x1b && size === 24) uuidOffset = offset + 8;
      offset += size;
    }
    if (uuidOffset === undefined) throw new Error('missing Mach-O UUID command');
    // Replace the linker UUID before signing so it cannot make the final signature vary by build.
    createHash('sha256')
      .update(recipeSha256)
      .update(String(cpuType))
      .digest()
      .copy(binary, uuidOffset, 0, 16);
  }
  writeFileSync(path, binary);
}

function manifestFor(path: string) {
  return {
    sourceSha256,
    recipeSha256,
    binarySha256: sha256(readFileSync(path)),
    cdhashes: cdhashes(path),
  };
}

function verifyPackagedHelper() {
  if (!existsSync(output) || !existsSync(manifestOutput)) {
    throw new Error('packaged helper provenance is missing');
  }
  const manifest = JSON.parse(readFileSync(manifestOutput, 'utf8'));
  if (
    manifest.sourceSha256 !== sourceSha256 ||
    manifest.recipeSha256 !== recipeSha256 ||
    manifest.binarySha256 !== sha256(readFileSync(output)) ||
    !Array.isArray(manifest.cdhashes) ||
    manifest.cdhashes.length !== 2 ||
    !manifest.cdhashes.every(
      (hash: unknown) => typeof hash === 'string' && /^[a-f0-9]{40}$/.test(hash),
    )
  ) {
    throw new Error('packaged helper provenance does not match');
  }
  if (process.platform !== 'darwin') return;
  commandOutput(signer, ['--verify', '--strict', output]);
  if (JSON.stringify(manifest.cdhashes) !== JSON.stringify(cdhashes(output))) {
    throw new Error('packaged helper signature does not match');
  }
}

function build() {
  const activeCompiler = commandOutput(compiler, ['--sdk', 'macosx', 'clang', '--version']).split(
    '\n',
  )[0];
  if (activeCompiler !== compilerVersion) {
    throw new Error(`expected ${compilerVersion}, received ${activeCompiler}`);
  }
  const activeSdk = commandOutput(compiler, ['--sdk', 'macosx', '--show-sdk-version']);
  if (activeSdk !== sdkVersion)
    throw new Error(`expected macOS SDK ${sdkVersion}, received ${activeSdk}`);
  const sdk = commandOutput(compiler, ['--sdk', 'macosx', '--show-sdk-path']);

  const scratch = mkdtempSync(join(nativeDir, '.darwin-text-reader-'));
  try {
    const sourceFile = join(scratch, 'text-reader.m');
    const binary = join(scratch, helperName);
    const manifest = `${binary}.json`;
    writeFileSync(sourceFile, source, { mode: 0o600 });
    const inputs: Record<string, string> = {
      '<source>': sourceFile,
      '<sdk>': sdk,
      '<output>': binary,
    };
    commandOutput(
      compiler,
      compilerArguments.map((arg) => inputs[arg] ?? arg),
    );
    normalizeMachOUuids(binary);
    commandOutput(signer, [...signerArguments, binary]);
    commandOutput(signer, ['--verify', '--strict', binary]);
    chmodSync(binary, 0o755);
    writeFileSync(manifest, `${JSON.stringify(manifestFor(binary), null, 2)}\n`);
    renameSync(binary, output);
    renameSync(manifest, manifestOutput);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

try {
  if (process.argv.includes('--verify-only') || process.platform !== 'darwin') {
    verifyPackagedHelper();
  } else {
    if (!process.argv.includes('--force-rebuild')) {
      try {
        verifyPackagedHelper();
        process.exit(0);
      } catch {
        // Missing or stale artifacts need a fresh pinned build.
      }
    }
    build();
  }
} catch (error) {
  console.error(
    `build-darwin-text-reader-helper: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exitCode = 1;
}
