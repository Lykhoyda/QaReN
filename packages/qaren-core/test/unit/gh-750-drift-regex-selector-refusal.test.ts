// GH #750 defect 3 (B223-class): maestro-runner translates Maestro regex text
// selectors into literal WDA `label CONTAINS[c]` predicates that can never match,
// so they must be found, including those nested under runFlow.commands.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findRegexTextSelectors } from '../../dist/domain/engine-pin.js';

test('gh-750: finds regex-shaped text selectors at the top level', () => {
  const commands = [
    { launchApp: { appId: 'com.example.app', clearState: true } },
    { tapOn: '.*Getsafe.*http://.*' },
    { assertVisible: 'Home' },
  ];
  assert.deepEqual(findRegexTextSelectors(commands), ['.*Getsafe.*http://.*']);
});

test('gh-750: finds regex selectors nested under runFlow.commands', () => {
  const commands = [
    {
      runFlow: {
        when: { visible: 'DEVELOPMENT SERVERS' },
        commands: [{ tapOn: '.*Getsafe.*http://.*' }],
      },
    },
  ];
  assert.deepEqual(findRegexTextSelectors(commands), ['.*Getsafe.*http://.*']);
});

test('gh-750: finds regex selectors in object form and class/alternation shapes', () => {
  const commands = [
    { tapOn: { text: 'OTP \\d{6}' } },
    { assertVisible: { text: '(Continue|Weiter)' } },
    { tapOn: '[A-Z]ubmit' },
  ];
  assert.deepEqual(findRegexTextSelectors(commands), [
    'OTP \\d{6}',
    '(Continue|Weiter)',
    '[A-Z]ubmit',
  ]);
});

test('gh-750: plain literals and id selectors are not flagged', () => {
  const commands = [
    { tapOn: 'Continue' },
    { tapOn: { id: 'submit-button' } },
    { inputText: 'user.*name' },
  ];
  assert.deepEqual(findRegexTextSelectors(commands), []);
});

test('gh-750: complete regex syntax includes wildcard and grouping forms', () => {
  assert.deepEqual(findRegexTextSelectors([{ tapOn: 'Log.n' }]), ['Log.n']);
  assert.deepEqual(findRegexTextSelectors([{ tapOn: '^Login$' }]), ['^Login$']);
  assert.deepEqual(findRegexTextSelectors([{ assertVisible: '3.5 stars (12 ratings)' }]), [
    '3.5 stars (12 ratings)',
  ]);
});

test('gh-812: finds regex text in a scroll target and in copyTextFrom', () => {
  assert.deepEqual(
    findRegexTextSelectors([{ scrollUntilVisible: { element: 'Log.n', direction: 'DOWN' } }]),
    ['Log.n'],
  );
  assert.deepEqual(findRegexTextSelectors([{ copyTextFrom: 'Order.*' }]), ['Order.*']);
});
