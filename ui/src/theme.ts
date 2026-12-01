export type Theme = 'dark' | 'light';

export const THEME_KEY = 'fx-theme';

/** A stored choice wins; with none stored the person's system setting decides, and dark is the fallback. */
export function chooseTheme(stored: string | null, systemPrefersLight: boolean): Theme {
  if (stored === 'dark' || stored === 'light') return stored;
  return systemPrefersLight ? 'light' : 'dark';
}

export function otherTheme(theme: Theme): Theme {
  return theme === 'dark' ? 'light' : 'dark';
}
