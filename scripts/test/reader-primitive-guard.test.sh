#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
# A second XCTest send must not disappear behind an earlier counted gesture.
node --input-type=module-typescript <<'TS'
import { readdirSync, readFileSync } from 'node:fs';
import { strict as assert } from 'node:assert';
const root = 'packages/qaren-ios-runner/QarenIosRunner/QarenIosRunnerUITests';
function uncounted(source: string) {
  const code = source.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, '');
  const actions = /(?:\b(?!case\b)[\w.]+|[?)\]])\s*\.\s*(?:(?:tap|doubleTap|twoFingerTap|tapWithNumberOfTaps|press|swipe\w+|pinch|rotate|typeText|typeKey|click|rightClick|launch|activate|terminate|adjust)(?:\s*\(|\b(?=[ \t]*(?:[;,}]|$)))|orientation\s*=(?!=))|\(RunnerMsgSendSynthesize\)objc_msgSend/gm;
  return [...code.matchAll(actions)].filter((match) => {
    const before = code.slice(0, match.index);
    if (match[0] === 'self.orientation =') return false;
    return !/(?:\b(?:gesture|nativeAction)\(\.\w+\)\s*\{|\bcountedSend\(\^BOOL\{\s*return \()\s*$/.test(before);
  }).map((match) => match[0]);
}
assert.deepEqual(uncounted('gesture(.tap) { target.tap() }; target.doubleTap()'), ['target.doubleTap(']);
assert.equal(uncounted('app.buttons.firstMatch?.tap(); resolve().press(forDuration: 0.1); let action = target.tap').length, 3);
const files = readdirSync(root, {recursive: true, encoding: 'utf8'}).filter((path) =>
  /\.(swift|m)$/.test(path) && (!/Tests?\.swift$/.test(path) || path === 'QarenIosRunnerTests.swift'));
assert(files.includes('QarenIosRunnerTests+Interaction.swift'));
const bypasses = files.flatMap((file) => uncounted(readFileSync(`${root}/${file}`, 'utf8')).map((call) => `${file}: ${call}`));
assert.deepEqual(bypasses, []);
TS
