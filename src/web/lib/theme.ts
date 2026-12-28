import { useEffect, useState } from 'react';
import { ACCENT_CSS_VARS, accentCssVariables, DEFAULT_ACCENT_COLOR, deriveAccentPalette, normalizeAccentColor } from '../../shared/theme';
import { storageGet, storageSet } from './utils';

export type Theme = 'light' | 'dark' | 'system';

const media = () => window.matchMedia('(prefers-color-scheme: dark)');
let currentAccent = '';

function syncAccentStyles(): void {
  const root = document.documentElement;
  const dark = root.classList.contains('dark');
  const meta = document.querySelector('meta[name="theme-color"]');
  if (!currentAccent) {
    for (const key of ACCENT_CSS_VARS) root.style.removeProperty(key);
    meta?.setAttribute('content', dark ? '#0d0d11' : DEFAULT_ACCENT_COLOR);
    return;
  }
  const palette = deriveAccentPalette(currentAccent);
  const shades = dark ? palette.dark : palette.light;
  for (const [key, value] of Object.entries(accentCssVariables(shades))) {
    root.style.setProperty(key, value);
  }
  meta?.setAttribute('content', dark ? '#0d0d11' : shades.primary);
}

export function applyAccentColor(accent: string | null | undefined): void {
  currentAccent = normalizeAccentColor(accent) ?? '';
  storageSet('oi.accent', currentAccent);
  syncAccentStyles();
}

export function applyTheme(theme: Theme): void {
  const dark = theme === 'dark' || (theme === 'system' && media().matches);
  document.documentElement.classList.toggle('dark', dark);
  syncAccentStyles();
}

export function useTheme(): [Theme, (t: Theme) => void] {
  const [theme, setTheme] = useState<Theme>(() => storageGet<Theme>('oi.theme', 'system'));
  useEffect(() => {
    applyTheme(theme);
    storageSet('oi.theme', theme);
    if (theme !== 'system') return;
    const m = media();
    const onChange = () => applyTheme('system');
    m.addEventListener('change', onChange);
    return () => m.removeEventListener('change', onChange);
  }, [theme]);
  return [theme, setTheme];
}

// Whether the dark theme is showing right now; follows theme changes and the system setting.
export function useIsDark(): boolean {
  const [dark, setDark] = useState(() => document.documentElement.classList.contains('dark'));
  useEffect(() => {
    const el = document.documentElement;
    const observer = new MutationObserver(() => setDark(el.classList.contains('dark')));
    observer.observe(el, { attributes: true, attributeFilter: ['class'] });
    return () => observer.disconnect();
  }, []);
  return dark;
}

// Applied before React renders, to avoid a flash of the wrong theme.
export function initTheme(): void {
  currentAccent = normalizeAccentColor(storageGet<string>('oi.accent', '')) ?? '';
  applyTheme(storageGet<Theme>('oi.theme', 'system'));
}
