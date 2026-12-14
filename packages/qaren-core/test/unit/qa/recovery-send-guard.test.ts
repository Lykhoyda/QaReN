import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import ts from 'typescript';

// The row and timing models have a numeric send breakdown, not a WebSocket.
const timingFields = new Set([
  'qa/timing.ts:input',
  'qa/timing.ts:event',
  'qa/row-timing.ts:event',
  'qa/row-timing.ts:window',
  'qa/walk.ts:measured',
  'qa/walker.ts:result',
]);

// A second send outside the write-ahead adapters would look like one successful action.
function bypasses(path: string, text: string) {
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const failures: string[] = [];
  function visit(node: ts.Node) {
    const violation = (rule: string) =>
      failures.push(
        `${path}:${file.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${rule}`,
      );
    if (
      path !== 'qa/fixture/keys.ts' &&
      (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) &&
      node.text === 'QAREN_RECOVERY_FIXTURE'
    )
      violation('fixture key');
    if (
      path !== 'device-exec.ts' &&
      ts.isStringLiteralLike(node) &&
      /^(node:)?child_process$/.test(node.text) &&
      !(ts.isImportDeclaration(node.parent) && node.parent.importClause?.isTypeOnly)
    )
      violation('device execution');
    if (path !== 'cdp/send.ts') {
      if (ts.isBindingElement(node) && (node.propertyName ?? node.name).getText() === 'send') {
        // performSetup receives the client's already observed sendForSetup callback.
        const binding = node.parent.parent;
        if (
          !(
            path === 'cdp/setup.ts' &&
            ts.isVariableDeclaration(binding) &&
            binding.initializer?.getText() === 'opts'
          )
        )
          violation('socket send');
      }
      if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
        const key = ts.isPropertyAccessExpression(node) ? node.name : node.argumentExpression;
        if ((ts.isIdentifier(key) || ts.isStringLiteralLike(key)) && key.text === 'send') {
          const receiver = `${path}:${node.expression.getText()}`;
          const timing = timingFields.has(receiver) && !ts.isCallExpression(node.parent);
          if (!timing && receiver !== 'qa/draw.ts:port') violation('socket send');
        }
      }
    }
    if (/^runners\/qaren-(ios|android)-runner-client\.ts$/.test(path) && ts.isIdentifier(node)) {
      const parent = node.parent;
      if (node.text === 'fetchImpl') {
        const declared = ts.isVariableDeclaration(parent) && parent.name === node;
        const testSeam =
          ts.isBinaryExpression(parent) &&
          parent.left === node &&
          parent.operatorToken.kind === ts.SyntaxKind.EqualsToken;
        const guarded =
          ts.isCallExpression(parent) &&
          parent.expression.getText() === 'readerFetch' &&
          parent.arguments[0] === node;
        if (!declared && !testSeam && !guarded) violation('runner HTTP');
      }
      if (node.text === 'fetch' && !ts.isTypeQueryNode(parent)) {
        const def = parent.parent;
        if (
          !(
            ts.isPropertyAccessExpression(parent) &&
            ts.isVariableDeclaration(def) &&
            def.name.getText() === 'fetchImpl'
          )
        )
          violation('runner HTTP');
      }
      if (node.text === 'cancellableFetch' || node.text === 'fetcher') violation('runner HTTP');
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return failures;
}

test('direct transport calls and inherited fixture reads fail the send inventory', () => {
  const bad = bypasses(
    'runners/qaren-ios-runner-client.ts',
    `
    import { spawn as run } from 'node:child_process';
    run('xcrun', args); socket?.send(message); const forward = other['send'];
    if (process.env['QAREN_RECOVERY_FIXTURE']) fetchImpl(url);
    const { send: forwardLater } = ws; const issue = fetchImpl; issue(url);
  `,
  );
  assert.deepEqual(
    bad.map((entry) => entry.split(' ').slice(1).join(' ')),
    [
      'device execution',
      'socket send',
      'socket send',
      'fixture key',
      'runner HTTP',
      'socket send',
      'runner HTTP',
    ],
  );
});

test('Core sends and activation stay behind their observed boundaries', () => {
  const root = join(import.meta.dirname, '../../../src');
  const found = readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter((path) => path.endsWith('.ts'))
    .flatMap((path) => bypasses(path, readFileSync(join(root, path), 'utf8')));
  assert.deepEqual(found, []);
});
