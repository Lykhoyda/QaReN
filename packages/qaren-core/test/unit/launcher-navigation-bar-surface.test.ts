import assert from 'node:assert/strict';
import { test } from 'node:test';
import { foregroundSurfaceFromSnapshot } from '../../dist/handlers/expo-dev-menu.js';
import { okResult } from '../../dist/utils.js';

// Intent: on an Android device whose launcher draws the navigation bar, the app is read as in front,
// while anything that really covers it is not. Every bar below is a window read from an emulator with
// Android's plain system image, clipped to the display as the runner's snapshot sends it.
const APP = 'com.example.app';
const LAUNCHER = 'com.android.launcher3';

const node = (packageName: string, identifier: string, bounds: number[], label = '') => {
  const [left = 0, top = 0, right = 0, bottom = 0] = bounds;
  return {
    type: 'android.view.View',
    label,
    identifier,
    packageName,
    rect: { x: left, y: top, width: right - left, height: bottom - top },
  };
};
type Node = ReturnType<typeof node>;

const app = (display: number[]): Node[] => [
  node(APP, 'content', display),
  node(APP, 'title', [100, 500, 600, 560], 'Welcome'),
];

const phone = [0, 0, 1080, 2400];
const phoneBar = [
  node(LAUNCHER, '', [0, 2274, 1080, 2400]),
  node(LAUNCHER, 'taskbar_container', [0, 2274, 1080, 2400]),
  node(LAUNCHER, 'taskbar_scrim', [0, 2274, 1080, 2400]),
  node(LAUNCHER, 'navbuttons_view', [0, 2274, 1080, 2400]),
  node(LAUNCHER, 'end_nav_buttons', [124, 2274, 954, 2400]),
  node(LAUNCHER, 'back', [125, 2279, 332, 2395], 'Back'),
  node(LAUNCHER, 'home', [434, 2279, 644, 2395], 'Home'),
  node(LAUNCHER, 'recent_apps', [746, 2279, 953, 2395], 'Recents'),
];

const turned = [0, 0, 2400, 1080];
const turnedBar = [
  node(LAUNCHER, '', [2274, 0, 2400, 1080]),
  node(LAUNCHER, 'taskbar_container', [2274, 0, 2400, 1080]),
  node(LAUNCHER, 'back', [2279, 746, 2395, 953], 'Back'),
  node(LAUNCHER, 'taskbar_bubbles_container', [2274, 0, 2400, 1080]),
];

// A tablet's bar also holds app icons, whose only identifier is their label.
const tablet = [0, 0, 2560, 1600];
const tabletBar = [
  node(LAUNCHER, '', [0, 1366, 2560, 1600]),
  node(LAUNCHER, 'taskbar_container', [0, 1366, 2560, 1600]),
  node(LAUNCHER, 'taskbar_view', [0, 1488, 2560, 1600]),
  node(LAUNCHER, 'Calendar', [1136, 1496, 1232, 1592], 'Calendar'),
];

// The same tablet turned, with no app icons in its bar. Android takes touches only on the three buttons then,
// and the runner cuts every frame to that area but leaves the empty side containers where they are.
const turnedTablet = [0, 0, 1600, 2560];
const turnedTabletBar = [
  node(LAUNCHER, '', [1090, 2376, 1450, 2464]),
  node(LAUNCHER, 'taskbar_container', [1090, 2376, 1450, 2464]),
  node(LAUNCHER, 'taskbar_scrim', [1090, 2376, 1450, 2464]),
  node(LAUNCHER, 'navbuttons_view', [1090, 2376, 1450, 2464]),
  node(LAUNCHER, 'start_contextual_buttons', [32, 2364, 152, 2476]),
  node(LAUNCHER, 'end_nav_buttons', [1090, 2376, 1450, 2464]),
  node(LAUNCHER, 'back', [1090, 2376, 1178, 2464], 'Back'),
  node(LAUNCHER, 'home', [1226, 2376, 1314, 2464], 'Home'),
  node(LAUNCHER, 'recent_apps', [1362, 2376, 1450, 2464], 'Recents'),
  node(LAUNCHER, 'end_contextual_buttons', [1558, 2364, 1600, 2476]),
];

const surface = (nodes: Node[]) => foregroundSurfaceFromSnapshot(okResult({ nodes }), APP);

test('the app under the launcher’s navigation bar is in front', () => {
  assert.equal(surface([...phoneBar, ...app(phone)]), 'app', 'phone');
  assert.equal(surface([...turnedBar, ...app(turned)]), 'app', 'turned phone');
  assert.equal(surface([...tabletBar, ...app(tablet)]), 'app', 'tablet');
  assert.equal(surface([...turnedTabletBar, ...app(turnedTablet)]), 'app', 'turned tablet');
});

test('the developer menu is still recognised above the launcher’s navigation bar', () => {
  const menu = ['Copy system info', 'Open DevTools'].map((label, row) =>
    node(APP, label, [60, 1500 + row * 100, 1020, 1600 + row * 100], label),
  );
  assert.equal(surface([...phoneBar, ...app(phone), ...menu]), 'expo_dev_menu');
});

test('what covers the app beside the launcher’s navigation bar is not the bar', () => {
  const home = node(LAUNCHER, 'workspace', phone);
  assert.equal(surface([...phoneBar, home, ...app(phone)]), 'unknown', 'the launcher’s own screen');

  const prompt = node('com.android.permissioncontroller', 'grant_dialog', [80, 900, 1000, 1500]);
  assert.equal(surface([...phoneBar, prompt, ...app(phone)]), 'unknown', 'a permission prompt');

  const other = node('com.example.other', 'home', [434, 2279, 644, 2395], 'Home');
  assert.equal(surface([...phoneBar, other, ...app(phone)]), 'unknown', 'another app over the bar');

  // The tablet's bar while the menu of an app icon in it is open.
  const stretched = [
    node(LAUNCHER, 'taskbar_container', tablet),
    node(LAUNCHER, 'popup_container', [1132, 1266, 1564, 1474]),
  ];
  assert.equal(surface([...stretched, ...app(tablet)]), 'unknown', 'a menu opened from the bar');
});
