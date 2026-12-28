// What a run of an installed app keeps of the app's screen: everything, pictures only, or neither text nor pictures.
export type ScreenContent = 'show' | 'hide-text' | 'hide-all';

export const isScreenContent = (value: unknown): value is ScreenContent =>
  value === 'show' || value === 'hide-text' || value === 'hide-all';
