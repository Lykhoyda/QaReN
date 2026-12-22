import '../../helpers/private-tmp.ts';
// A Wait on something shown right above the open iOS keyboard. A real check failed a saved note, whole on screen
// above the keyboard, as "has its centre covered (overlay)"; what the keyboard or the app hides must keep failing.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { centreCovered, scrollUntilEvidence, targetEvidence } from '../../../dist/qa/resolve.js';
import type { Screen } from '../../../dist/qa/screen.js';
import { noteScreen, READINGS, type NoteScreen } from './keyboard-edge-fixtures.ts';

const waits = (quoted: string, screen: Screen) =>
  targetEvidence({ quoted, phrase: quoted }, screen) === 'pass';

for (const [reading, rows] of Object.entries(READINGS)) {
  const shown: [string, NoteScreen][] = [
    ['in its list', {}],
    ['on a screen without a list', { unlisted: true }],
    ['with a button of its own at its centre', { inRow: [[180, 536, 42, 26]] }],
  ];
  for (const [where, shape] of shown)
    test(`a Wait passes on a note shown whole above the keyboard ${where} (${reading} reading)`, () => {
      const screen = noteScreen(rows, shape);
      assert.equal(waits('profile-note-0', screen), true);
    });

  test(`a Wait passes on the note's text above the keyboard (${reading} reading)`, () => {
    assert.equal(waits('Ready for the demo', noteScreen(rows)), true);
  });

  test(`a Wait passes on a button beside the note, under the list's scroll indicator (${reading} reading)`, () => {
    assert.equal(waits('in-row-0', noteScreen(rows, { inRow: [[358, 536, 26, 26]] })), true);
  });

  test(`a Wait passes on an alert's button above the keyboard, over the app's own bar (${reading} reading)`, () => {
    const screen = noteScreen(rows, {
      alertButton: [57, 514, 288, 48],
      over: [[0, 520, 402, 40]],
    });
    assert.equal(waits('OK', screen), true);
  });

  test(`a Tap or a scroll still keeps that note clear of the keyboard's edge (${reading} reading)`, () => {
    const screen = noteScreen(rows);
    const note = screen.elements.find((e) => e.testID === 'profile-note-0')!;
    assert.equal(centreCovered(note, screen), true);
    for (const quoted of ['profile-note-0', 'Ready for the demo'])
      assert.notEqual(scrollUntilEvidence({ quoted, phrase: quoted }, screen), 'pass');
  });

  const hidden: [string, NoteScreen][] = [
    // Centre at y 574, under the keyboard's drawn background but above its Keyboard element.
    ['behind the drawn top of the keyboard', { noteY: 555 }],
    ['behind the keys', { noteY: 600 }],
    ['behind an app bar resting on the keyboard', { over: [[0, 536, 402, 30]] }],
    ['behind an app bar floating above the keyboard', { over: [[0, 536, 402, 24]] }],
    ['behind a small app button', { over: [[180, 536, 42, 26]] }],
    ['behind an app bar, with no list around it', { unlisted: true, over: [[0, 520, 402, 46]] }],
    ['behind a toolbar docked to the keyboard', { docked: [[0, 536, 402, 30]] }],
    ['above a keyboard whose drawn top the capture lacks', { bareKeyboard: true }],
  ];
  for (const [where, shape] of hidden)
    test(`a Wait keeps failing on a note ${where} (${reading} reading)`, () => {
      const screen = noteScreen(rows, shape);
      assert.equal(waits('profile-note-0', screen), false);
      assert.equal(waits('Ready for the demo', screen), false);
    });
}
