import type { BlockPlatform } from './blocks.js';
import type { Block } from './plan.js';

export function keyboardEnterRefusal(platform: BlockPlatform | undefined) {
  return {
    code: platform === 'ios' ? 'KEYBOARD_PLATFORM_UNSUPPORTED' : 'KEYBOARD_ENTER_UNAVAILABLE',
    message: "Keyboard Enter and Keyboard Done are unavailable. Tap the app's own submit control.",
  };
}

export function planHasKeyboardEnter(blocks: readonly Block[]): boolean {
  return blocks.some((block) => block.items.some((item) => item.kind === 'keyboard-enter'));
}
