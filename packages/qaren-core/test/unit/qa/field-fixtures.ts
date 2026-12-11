import { applyNativePrivateInputs } from '../../../dist/qa/private-input.js';
import {
  join,
  type DigestEntry,
  type Front,
  type NativeNode,
  type Screen,
} from '../../../dist/qa/screen.js';

export const fieldId = 'login_email';
export const viewport = { x: 0, y: 0, width: 720, height: 1600 };
export const fieldFrame = { x: 39, y: 325, width: 300, height: 73 };
export const fieldTypes = {
  android: {
    input: 'android.widget.EditText',
    text: 'android.widget.TextView',
    view: 'android.view.ViewGroup',
    button: 'android.widget.Button',
  },
  ios: { input: 'TextField', text: 'StaticText', view: 'Other', button: 'Button' },
};

export function fieldNode(type: string, extra: Partial<NativeNode> = {}): NativeNode {
  return {
    ref: '@field',
    identifier: fieldId,
    parentIndex: 2,
    type,
    rect: fieldFrame,
    label: 'Email address',
    enabled: true,
    hittable: true,
    visibleToUser: true,
    ...extra,
  };
}

export function fieldScreen(
  children: NativeNode[],
  digest: DigestEntry[] = [],
  options: { front?: Front; readReact?: boolean; incomplete?: boolean } = {},
): Screen {
  const nodes: NativeNode[] = [
    { ref: '@app', type: 'Application', rect: viewport },
    { ref: '@window', type: 'Window', rect: viewport, parentIndex: 0 },
    { ref: '@page', type: 'Other', rect: viewport, parentIndex: 1 },
    ...children,
  ];
  const react = options.readReact === false ? 'unknown' : 'complete';
  const screen = applyNativePrivateInputs(
    join(nodes, digest, options.front, { native: 'unknown', react }),
    nodes,
  );
  screen.captureCoverage = { native: options.incomplete ? 'incomplete' : 'complete', react };
  return screen;
}

export function guardFieldText(screen: Screen, access: (key: string) => void): Screen {
  const guard = (target: object, keys: string[]) => {
    for (const key of keys) {
      const value = Reflect.get(target, key);
      Object.defineProperty(target, key, {
        get() {
          access(key);
          return value;
        },
      });
    }
  };
  for (const el of screen.elements) guard(el, ['label', 'value', 'placeholder']);
  guard(screen, [
    'visibleText',
    'paintedText',
    'labelText',
    'unresolvedText',
    'uncoveredText',
    'uncoveredLabelText',
  ]);
  return screen;
}
