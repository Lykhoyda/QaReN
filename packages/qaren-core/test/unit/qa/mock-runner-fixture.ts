// Stands in for xcodebuild and adb where QaReN starts its own runner, as the process it starts. Each
// start is written down and serves the runner's health under the identity it was started with, or ends
// as the script says. It also stands in for the commands that ask for the app's name and its links and
// that open a link, and writes down each link opened. Any other command fails.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { basename, join } from 'node:path';
import * as protocol from '../../../dist/runners/protocol.js';

const [, path, ...args] = process.argv;
const { dir, ends } = JSON.parse(process.env.QAREN_MOCK_RUNNER!);
const starts = join(dir, 'starts');
const forwarded = join(dir, 'forwarded');
const command = `${basename(path)} ${args.join(' ')}`;

function answer(text: string): never {
  process.stdout.write(`${text}\n`);
  process.exit(0);
}

if (command.endsWith(' get-state')) answer('device');
// The app under test, which no runner start may touch.
if (command.endsWith(' pidof com.example.synthetic')) answer('41');
if (/^xcrun simctl spawn \S+ launchctl list$/.test(command))
  answer('41\t0\tUIKitApplication:com.example.synthetic[1]');
if (/ install -r \S.*\.apk$/.test(command)) answer('Success');
if (command.includes(' simctl appinfo '))
  answer(`{\n    CFBundleDisplayName = "Test App";\n    Path = "${dir}";\n}`);
if (command.startsWith('plutil ')) answer('[{"CFBundleURLSchemes":["myapp"]}]');
if (command.includes(' resolve-activity ')) answer('  packageName=com.example.synthetic');
if (/ (simctl openurl|shell am start) /.test(command)) {
  appendFileSync(join(dir, 'links'), 'opened\n');
  answer('');
}
const forward = / forward tcp:(\d+) tcp:\d+$/.exec(command);
if (forward) {
  // Walks run side by side here, so the port each of them asks for first is taken; the next it asks
  // for is one the system picks.
  if (Number(forward[1]) < 32_768) process.exit(1);
  writeFileSync(forwarded, forward[1]);
  answer(forward[1]);
}
const ios = command.startsWith('xcodebuild test-without-building ');
if (!ios && !/^adb .*shell am instrument /.test(command)) process.exit(1);

appendFileSync(starts, 'start\n');
const end = ends[readFileSync(starts, 'utf8').length / 6 - 1];
if (end === 'dies') process.exit(1);
if (end === 'cancelled') process.kill(process.ppid, 'SIGTERM');
const own = (name: string) => (ios ? process.env[name] : args[args.indexOf(name) + 1]);
const server = createServer((_request, response) =>
  response.end(
    JSON.stringify({
      ok: true,
      protocolVersion: 2,
      runnerVersion: protocol.getPluginVersion(),
      commands: ios ? protocol.REQUIRED_IOS_COMMANDS : protocol.REQUIRED_ANDROID_COMMANDS,
      capabilities: [
        ...(ios ? protocol.REQUIRED_IOS_FEATURES : protocol.REQUIRED_ANDROID_FEATURES),
        'PLATFORM_PRESENCE_V2',
      ],
      instanceId: own('RN_RUNNER_INSTANCE_ID'),
      sessionId: own('RN_RUNNER_SESSION_ID'),
      claimEpoch: Number(own('RN_RUNNER_CLAIM_EPOCH')),
      deviceId: own('RN_RUNNER_DEVICE_ID'),
      appId: own('RN_RUNNER_APP_ID'),
    }),
  ),
);
server.listen(ios ? 0 : Number(readFileSync(forwarded, 'utf8')), '127.0.0.1', () => {
  const { port } = server.address() as AddressInfo;
  if (ios) process.stdout.write(`RN_FAST_RUNNER_LISTENER_READY\nRN_FAST_RUNNER_PORT=${port}\n`);
});
// The walk it belongs to has ended.
const owner = process.ppid;
setInterval(() => process.ppid === owner || process.exit(), 50);
