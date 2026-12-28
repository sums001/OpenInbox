// Pure TypeScript color derivation & validation shared by the Worker and web app.
// No external dependencies: converts #RRGGBB into accessible light and dark CSS palettes.

export const DEFAULT_ACCENT_COLOR = '#4f46e5';
export const ACCENT_HEX_RE = /^#[0-9a-fA-F]{6}$/;

export const ACCENT_CSS_VARS = [
  '--primary',
  '--primary-hover',
  '--primary-soft',
  '--primary-fg',
  '--primary-text',
  '--ring',
  '--logo-start',
  '--logo-end',
] as const;

export const ACCENT_PRESETS: readonly { name: string; hex: string }[] = [
  { name: 'Indigo (Default)', hex: '#4f46e5' },
  { name: 'Blue', hex: '#2563eb' },
  { name: 'Sky', hex: '#0369a1' },
  { name: 'Teal', hex: '#0f766e' },
  { name: 'Emerald', hex: '#047857' },
  { name: 'Amber', hex: '#d97706' },
  { name: 'Orange', hex: '#ea580c' },
  { name: 'Rose', hex: '#e11d48' },
  { name: 'Pink', hex: '#db2777' },
  { name: 'Violet', hex: '#7c3aed' },
  { name: 'Slate', hex: '#475569' },
];

export interface AccentShades {
  primary: string;
  primaryHover: string;
  primarySoft: string;
  primaryFg: '#ffffff' | '#16161d';
  primaryText: string;
  ring: string;
  logoStart: string;
  logoEnd: string;
}

export interface AccentPalette {
  light: AccentShades;
  dark: AccentShades;
}

type Rgb = [number, number, number];

const WHITE_RGB: Rgb = [255, 255, 255];
const DARK_SURFACE_RGB: Rgb = [21, 21, 27]; // #15151b
const DARK_FG_HEX = '#16161d' as const;
const DARK_FG_RGB: Rgb = [22, 22, 29];

export function isValidAccentColor(value: string): boolean {
  return ACCENT_HEX_RE.test(value);
}

export function normalizeAccentColor(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!ACCENT_HEX_RE.test(trimmed)) return null;
  return trimmed.toLowerCase();
}

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

function hexToRgb(hex: string): Rgb {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function rgbToHex([r, g, b]: Rgb): string {
  const byte = (v: number) => clamp(Math.round(v), 0, 255).toString(16).padStart(2, '0');
  return `#${byte(r)}${byte(g)}${byte(b)}`;
}

function rgbToHsl([r, g, b]: Rgb): [number, number, number] {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  const d = max - min;
  if (d === 0) return [0, 0, l];
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h: number;
  if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0);
  else if (max === gn) h = (bn - rn) / d + 2;
  else h = (rn - gn) / d + 4;
  return [h * 60, s, l];
}

function hslToRgb(h: number, s: number, l: number): Rgb {
  const hue = ((h % 360) + 360) % 360;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = l - c / 2;
  let rn: number;
  let gn: number;
  let bn: number;
  if (hue < 60) [rn, gn, bn] = [c, x, 0];
  else if (hue < 120) [rn, gn, bn] = [x, c, 0];
  else if (hue < 180) [rn, gn, bn] = [0, c, x];
  else if (hue < 240) [rn, gn, bn] = [0, x, c];
  else if (hue < 300) [rn, gn, bn] = [x, 0, c];
  else [rn, gn, bn] = [c, 0, x];
  return [Math.round((rn + m) * 255), Math.round((gn + m) * 255), Math.round((bn + m) * 255)];
}

function mixRgb(a: Rgb, b: Rgb, weightA: number): Rgb {
  const w = clamp(weightA, 0, 1);
  return [
    Math.round(a[0] * w + b[0] * (1 - w)),
    Math.round(a[1] * w + b[1] * (1 - w)),
    Math.round(a[2] * w + b[2] * (1 - w)),
  ];
}

function linearize(channel: number): number {
  const c = channel / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

export function relativeLuminance(rgb: Rgb): number {
  return 0.2126 * linearize(rgb[0]) + 0.7152 * linearize(rgb[1]) + 0.0722 * linearize(rgb[2]);
}

export function contrastRatio(lum1: number, lum2: number): number {
  const lighter = Math.max(lum1, lum2);
  const darker = Math.min(lum1, lum2);
  return (lighter + 0.05) / (darker + 0.05);
}

const DARK_SURFACE_LUM = relativeLuminance(DARK_SURFACE_RGB);
const DARK_FG_LUM = relativeLuminance(DARK_FG_RGB);

export function pickForeground(bgRgb: Rgb): '#ffffff' | '#16161d' {
  const bgLum = relativeLuminance(bgRgb);
  const whiteContrast = contrastRatio(1, bgLum);
  const darkContrast = contrastRatio(DARK_FG_LUM, bgLum);
  return whiteContrast >= darkContrast ? '#ffffff' : DARK_FG_HEX;
}

export function hexContrastRatio(hexA: string, hexB: string): number {
  return contrastRatio(relativeLuminance(hexToRgb(hexA)), relativeLuminance(hexToRgb(hexB)));
}

export function deriveAccentPalette(inputHex: string): AccentPalette {
  const hex = normalizeAccentColor(inputHex) ?? DEFAULT_ACCENT_COLOR;
  const baseRgb = hexToRgb(hex);
  const [h, s, l] = rgbToHsl(baseRgb);

  // Light mode: keep user's exact color as primary and guarantee readable text on soft tints.
  const lightHoverRgb = hslToRgb(h, s, l < 0.15 ? clamp(l + 0.08, 0.06, 0.92) : clamp(l - 0.07, 0.06, 0.92));
  const lightSoftRgb = mixRgb(baseRgb, WHITE_RGB, 0.1);
  const lightSoftLum = relativeLuminance(lightSoftRgb);

  let lightTextL = Math.min(l, 0.48);
  let lightTextRgb = hslToRgb(h, s, lightTextL);
  while (lightTextL > 0.16 && contrastRatio(relativeLuminance(lightTextRgb), lightSoftLum) < 4.5) {
    lightTextL = Math.max(0.16, lightTextL - 0.02);
    lightTextRgb = hslToRgb(h, s, lightTextL);
  }

  const lightLogoStartRgb = hslToRgb(h, s, clamp(l + 0.06, 0.18, 0.78));

  // Dark mode: lift dark brand colors so they remain vibrant and legible on #15151b surfaces.
  const darkSat = s > 0.15 ? Math.min(1, s * 1.08) : s;
  let darkL = l < 0.62 ? Math.min(0.68, l + (0.68 - l) * 0.65) : Math.min(l, 0.78);
  let darkPrimaryRgb = hslToRgb(h, darkSat, darkL);
  while (darkL < 0.78 && contrastRatio(relativeLuminance(darkPrimaryRgb), DARK_SURFACE_LUM) < 4.2) {
    darkL = Math.min(0.78, darkL + 0.02);
    darkPrimaryRgb = hslToRgb(h, darkSat, darkL);
  }

  const darkHoverRgb = hslToRgb(h, darkSat, clamp(darkL + 0.06, 0.2, 0.88));
  const darkSoftRgb = mixRgb(darkPrimaryRgb, DARK_SURFACE_RGB, 0.18);
  const darkSoftLum = relativeLuminance(darkSoftRgb);

  const darkTextSat = s > 0.1 ? Math.min(1, s * 1.1) : s;
  let darkTextL = Math.max(darkL + 0.12, 0.76);
  let darkTextRgb = hslToRgb(h, darkTextSat, darkTextL);
  while (darkTextL < 0.94 && contrastRatio(relativeLuminance(darkTextRgb), darkSoftLum) < 4.5) {
    darkTextL = Math.min(0.94, darkTextL + 0.02);
    darkTextRgb = hslToRgb(h, darkTextSat, darkTextL);
  }

  const darkLogoEndRgb = hslToRgb(h, darkSat, clamp(darkL - 0.12, 0.18, 0.68));

  return {
    light: {
      primary: hex,
      primaryHover: rgbToHex(lightHoverRgb),
      primarySoft: rgbToHex(lightSoftRgb),
      primaryFg: pickForeground(baseRgb),
      primaryText: rgbToHex(lightTextRgb),
      ring: `rgb(${baseRgb[0]} ${baseRgb[1]} ${baseRgb[2]} / 0.42)`,
      logoStart: rgbToHex(lightLogoStartRgb),
      logoEnd: rgbToHex(lightHoverRgb),
    },
    dark: {
      primary: rgbToHex(darkPrimaryRgb),
      primaryHover: rgbToHex(darkHoverRgb),
      primarySoft: rgbToHex(darkSoftRgb),
      primaryFg: pickForeground(darkPrimaryRgb),
      primaryText: rgbToHex(darkTextRgb),
      ring: `rgb(${darkPrimaryRgb[0]} ${darkPrimaryRgb[1]} ${darkPrimaryRgb[2]} / 0.5)`,
      logoStart: rgbToHex(darkPrimaryRgb),
      logoEnd: rgbToHex(darkLogoEndRgb),
    },
  };
}

export function accentCssVariables(shades: AccentShades): Record<(typeof ACCENT_CSS_VARS)[number], string> {
  return {
    '--primary': shades.primary,
    '--primary-hover': shades.primaryHover,
    '--primary-soft': shades.primarySoft,
    '--primary-fg': shades.primaryFg,
    '--primary-text': shades.primaryText,
    '--ring': shades.ring,
    '--logo-start': shades.logoStart,
    '--logo-end': shades.logoEnd,
  };
}
