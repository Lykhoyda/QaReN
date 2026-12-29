// GH #136 / D690+: dev-client picker reliability. Tests cover the new pure
// parser (parseFirstServerEntry) and the dismissPicker
// integration that uses them, including auto-advance race detection and the
// tightened waitForBundle cadence. Mock the agent-device wrapper via the
// underscore-prefixed test seams (_setRunAgentDeviceForTest, _setHasSessionForTest)
// so we can drive every branch deterministically without spawning a real CLI.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ownClock } from '../helpers/own-clock.ts';

const MOD_PATH = '../../dist/handlers/dev-client-picker.js';

// ── parseFirstServerEntry: host:port rows ─────────────────────────────

test('parseFirstServerEntry: matches IPv4 LAN address with Metro port', async () => {
  const { parseFirstServerEntry } = await import(MOD_PATH);
  assert.equal(parseFirstServerEntry('192.168.1.5:8081'), '192.168.1.5:8081');
});

test('parseFirstServerEntry: matches Android emulator alias', async () => {
  const { parseFirstServerEntry } = await import(MOD_PATH);
  assert.equal(parseFirstServerEntry('10.0.2.2:8081'), '10.0.2.2:8081');
});

test('parseFirstServerEntry: matches hostname with port', async () => {
  const { parseFirstServerEntry } = await import(MOD_PATH);
  assert.equal(parseFirstServerEntry('antons-macbook.local:8081'), 'antons-macbook.local:8081');
});

test('parseFirstServerEntry: ignores non-port colons', async () => {
  const { parseFirstServerEntry } = await import(MOD_PATH);
  assert.equal(parseFirstServerEntry('Updated at 11:42 AM'), null);
  assert.equal(parseFirstServerEntry('http://example.com:443/path'), 'example.com:443');
});

test('parseFirstServerEntry: rejects ports < 80 (avoids version strings)', async () => {
  const { parseFirstServerEntry } = await import(MOD_PATH);
  assert.equal(parseFirstServerEntry('react-native:0.76'), null);
  assert.equal(parseFirstServerEntry('v1.2:34'), null);
});

test('parseFirstServerEntry: rejects ports > 65535', async () => {
  const { parseFirstServerEntry } = await import(MOD_PATH);
  assert.equal(parseFirstServerEntry('host:99999'), null);
});

test('parseFirstServerEntry: returns null on empty/null input', async () => {
  const { parseFirstServerEntry } = await import(MOD_PATH);
  assert.equal(parseFirstServerEntry(''), null);
  assert.equal(parseFirstServerEntry(null), null);
  assert.equal(parseFirstServerEntry(undefined), null);
});

// ── parseFirstServerEntry: orchestrates matcher fallbacks ────────────

test('parseFirstServerEntry: prefers literal localhost when present', async () => {
  const { parseFirstServerEntry } = await import(MOD_PATH);
  const snapshot = 'Development servers\nlocalhost\n192.168.1.5:8081';
  assert.equal(parseFirstServerEntry(snapshot), 'localhost');
});

test('parseFirstServerEntry: falls through to port-pattern when no literal IP', async () => {
  const { parseFirstServerEntry } = await import(MOD_PATH);
  const snapshot = 'Development servers\nqaren-test-app\n192.168.1.5:8081';
  assert.equal(parseFirstServerEntry(snapshot), '192.168.1.5:8081');
});

test('parseFirstServerEntry: first-non-header fallback when no port-pattern match', async () => {
  const { parseFirstServerEntry } = await import(MOD_PATH);
  // Picker variant where the URL is hidden; only the manifest name is visible.
  const snapshot = 'Development servers\nqaren-test-app\nEnter URL manually';
  assert.equal(parseFirstServerEntry(snapshot), 'qaren-test-app');
});

test('parseFirstServerEntry: returns null when no header found', async () => {
  const { parseFirstServerEntry } = await import(MOD_PATH);
  assert.equal(parseFirstServerEntry('Welcome screen\nGet started'), null);
});

test('parseFirstServerEntry: skips footer rows in fallback', async () => {
  const { parseFirstServerEntry } = await import(MOD_PATH);
  const snapshot = 'Development servers\nServer-A\nEnter URL manually\nFetch development servers';
  assert.equal(parseFirstServerEntry(snapshot), 'Server-A');
});

// ── parseFirstServerEntry: post-review hardening (Gemini + Codex review) ──

test('parseFirstServerEntry: literal-IP match is whole-line, not substring', async () => {
  const { parseFirstServerEntry } = await import(MOD_PATH);
  // Decorative row containing "localhost" as part of a longer string must
  // NOT short-circuit to literal "localhost" — the smarter port-pattern
  // path should win. (Codex P2 / Gemini P1.)
  const snapshot = 'Development servers\nOpen localhost in browser\n192.168.1.5:8081';
  assert.equal(parseFirstServerEntry(snapshot), '192.168.1.5:8081');
});

test('parseFirstServerEntry: literal-IP match accepts host:port whole line', async () => {
  const { parseFirstServerEntry } = await import(MOD_PATH);
  // A row that's literally "localhost:8081" should still match — the head
  // before the colon is a literal IP, so this is a real localhost entry.
  const snapshot = 'Development servers\nlocalhost:8081';
  assert.equal(parseFirstServerEntry(snapshot), 'localhost:8081');
});

test('parseFirstServerEntry: footer deny-list is case-insensitive', async () => {
  const { parseFirstServerEntry } = await import(MOD_PATH);
  // Expo localization or casing change must not leak the footer through
  // the first-non-header fallback. (Codex P2 / Gemini implicit.)
  const snapshot = 'Development servers\nqaren-test-app\nENTER URL MANUALLY';
  assert.equal(parseFirstServerEntry(snapshot), 'qaren-test-app');
});

test('parseFirstServerEntry: rejects version-shape pseudo-hosts', async () => {
  const { parseFirstServerEntry } = await import(MOD_PATH);
  // Build/version banners on the picker (e.g., "build v1.2.3:456") must
  // not be returned as tap targets. (Gemini P2.)
  assert.equal(parseFirstServerEntry('build v1.2.3:1234'), null);
  assert.equal(parseFirstServerEntry('v123:456'), null);
});

test('parseFirstServerEntry: still accepts real hostnames alongside version-shapes', async () => {
  const { parseFirstServerEntry } = await import(MOD_PATH);
  // After the version-shape filter, a real `host:port` later in the same
  // string is still picked up.
  const text = 'build v1.2.3:1234 server 192.168.1.5:8081';
  assert.equal(parseFirstServerEntry(text), '192.168.1.5:8081');
});

// ── dismissPicker: integration with parseFirstServerEntry ────────────

test('dismissPicker: taps host:port row when picker shows LAN IP', async () => {
  const {
    _setRunAgentDeviceForTest,
    _resetRunAgentDeviceForTest,
    _setFetchCandidatesForTest,
    _resetFetchCandidatesForTest,
    _setPressCandidateForTest,
    _resetPressCandidateForTest,
    _setHasSessionForTest,
    _resetHasSessionForTest,
    dismissPicker,
  } = await import(MOD_PATH);
  _setHasSessionForTest(true);
  let pickerCheckCalls = 0;
  // snapshot still goes through runAgentDeviceFn
  _setRunAgentDeviceForTest(async (args) => {
    if (args[0] === 'snapshot') {
      return { content: [{ type: 'text', text: 'Development servers\n192.168.1.5:8081' }] };
    }
    return { isError: true, content: [{ type: 'text', text: 'unhandled' }] };
  });
  // find calls now go through fetchCandidatesFn
  _setFetchCandidatesForTest(async (text) => {
    if (text === 'Development servers') {
      pickerCheckCalls++;
      // First call: pre-tap auto-advance probe — picker still showing.
      // Subsequent: waitForBundle — picker is gone after tap.
      if (pickerCheckCalls === 1)
        return { ok: true, candidates: [{ ref: 'e1', label: 'Development servers' }] };
      return { ok: true, candidates: [] };
    }
    if (text === '192.168.1.5:8081') {
      return { ok: true, candidates: [{ ref: 'e2', label: '192.168.1.5:8081' }] };
    }
    return { ok: true, candidates: [] };
  });
  _setPressCandidateForTest(async (_candidate, _action) => {
    return {
      content: [{ type: 'text', text: JSON.stringify({ ok: true, data: { pressed: true } }) }],
    };
  });
  try {
    const result = await dismissPicker();
    assert.equal(result.dismissed, true);
    assert.match(result.reason, /192\.168\.1\.5:8081/);
  } finally {
    _resetRunAgentDeviceForTest();
    _resetFetchCandidatesForTest();
    _resetPressCandidateForTest();
    _resetHasSessionForTest();
  }
});

test('dismissPicker: returns dismissed:false with helpful reason when nothing matches', async () => {
  const {
    _setRunAgentDeviceForTest,
    _resetRunAgentDeviceForTest,
    _setFetchCandidatesForTest,
    _resetFetchCandidatesForTest,
    _setHasSessionForTest,
    _resetHasSessionForTest,
    dismissPicker,
  } = await import(MOD_PATH);
  _setHasSessionForTest(true);
  // snapshot goes through runAgentDeviceFn
  _setRunAgentDeviceForTest(async (args) => {
    if (args[0] === 'snapshot') {
      return { content: [{ type: 'text', text: 'No picker visible' }] };
    }
    return { isError: true, content: [{ type: 'text', text: 'no match' }] };
  });
  // find calls: auto-advance probe sees picker showing; no target found after snapshot
  _setFetchCandidatesForTest(async (_text) => {
    if (_text === 'Development servers') {
      // Auto-advance probe — picker still showing so we proceed to snapshot.
      return { ok: true, candidates: [{ ref: 'e1', label: 'Development servers' }] };
    }
    // No server entry found in snapshot text
    return { ok: true, candidates: [] };
  });
  try {
    const result = await dismissPicker();
    assert.equal(result.dismissed, false);
    assert.match(result.reason, /could not find a server entry/i);
  } finally {
    _resetRunAgentDeviceForTest();
    _resetFetchCandidatesForTest();
    _resetHasSessionForTest();
  }
});

// ── handleDevClientPicker: auto-advance race detection ───────────────

// ── waitForBundle: cadence — fast-then-slow polling ──────────────────

test('waitForBundle: returns within 500ms when picker dismissed quickly', async (t) => {
  const { _setFetchCandidatesForTest, _resetFetchCandidatesForTest, waitForBundle } = await import(
    MOD_PATH
  );
  const advance = ownClock(t);
  const looks = [];
  _setFetchCandidatesForTest(async () => {
    looks.push(Date.now());
    // The bundle loads between the first look and the second.
    if (looks.length < 2)
      return { ok: true, candidates: [{ ref: 'e1', label: 'Development servers' }] };
    return { ok: true, candidates: [] };
  });
  try {
    let returnedAt;
    void waitForBundle().then(() => (returnedAt = Date.now()));
    while (returnedAt === undefined && Date.now() < 500) await advance(10);
    assert.deepEqual(looks, [100, 200], 'a look every 100 ms while the picker may auto-advance');
    assert.equal(returnedAt, 200, 'returns at the look that finds the picker gone');
  } finally {
    _resetFetchCandidatesForTest();
  }
});

test('waitForBundle: bounded by ~10s wall-clock budget', async () => {
  const { _setFetchCandidatesForTest, _resetFetchCandidatesForTest, waitForBundle } = await import(
    MOD_PATH
  );
  // Always-loading mock: picker text always present.
  _setFetchCandidatesForTest(async () => ({
    ok: true,
    candidates: [{ ref: 'e1', label: 'Development servers' }],
  }));
  try {
    const start = Date.now();
    await waitForBundle();
    const elapsed = Date.now() - start;
    assert.ok(elapsed < 12_000, `waitForBundle should give up within ~10s; took ${elapsed}ms`);
  } finally {
    _resetFetchCandidatesForTest();
  }
});

test('handleDevClientPicker: returns success without tap when picker auto-advances mid-flight', async () => {
  const {
    _setRunAgentDeviceForTest,
    _resetRunAgentDeviceForTest,
    _setFetchCandidatesForTest,
    _resetFetchCandidatesForTest,
    _setHasSessionForTest,
    _resetHasSessionForTest,
    handleDevClientPicker,
  } = await import(MOD_PATH);
  let detectCalls = 0;
  _setHasSessionForTest(true);
  // snapshot should not be reached in auto-advance case
  _setRunAgentDeviceForTest(async (args) => {
    if (args[0] === 'snapshot') {
      return { content: [{ type: 'text', text: 'No picker visible' }] };
    }
    return { isError: true, content: [{ type: 'text', text: 'unexpected call' }] };
  });
  _setFetchCandidatesForTest(async (text) => {
    if (text === 'Development servers') {
      detectCalls++;
      // First call: picker visible (handleDevClientPicker proceeds to dismissPicker).
      // Second call (re-check inside dismissPicker.isDevClientPickerShowing): picker gone.
      if (detectCalls === 1)
        return { ok: true, candidates: [{ ref: 'e1', label: 'Development servers' }] };
      return { ok: true, candidates: [] };
    }
    return { ok: true, candidates: [] };
  });
  try {
    const result = await handleDevClientPicker();
    assert.equal(result?.dismissed, true);
    assert.match(result?.reason ?? '', /auto-advanced/i);
  } finally {
    _resetRunAgentDeviceForTest();
    _resetFetchCandidatesForTest();
    _resetHasSessionForTest();
  }
});
