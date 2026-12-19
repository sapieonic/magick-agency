import type { Elevation, ThemeMode } from './tokens.ts';

/**
 * Values derived from a palette's (or a brand's) data rather than stored in it: the radius scale
 * and the accent glow. Shared by the palette emitter (`css.ts`) and the console's brand override,
 * so a brand accent and a palette accent glow the same way.
 */

const HEX = /^#([0-9a-fA-F]{6})$/;
const ANY_HEX = /^#([0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const NUM = String.raw`[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?%?`;
/** `rgb(1, 2, 3)`, `rgba(1, 2, 3, 0.5)`, `rgb(1 2 3)`, `rgb(1 2 3 / 50%)`. */
const RGB_FN = new RegExp(
  `^rgba?\\(\\s*(${NUM})\\s*(?:,\\s*|\\s+)(${NUM})\\s*(?:,\\s*|\\s+)(${NUM})\\s*(?:(?:,|/)\\s*(${NUM})\\s*)?\\)$`,
  'i',
);

const round = (n: number, places: number) => Math.round(n * 10 ** places) / 10 ** places;
const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

/** A channel (`128`, `50%`) as 0..255, or an alpha (`0.5`, `50%`) as 0..1. */
const channel = (v: string) => clamp(v.endsWith('%') ? (parseFloat(v) / 100) * 255 : parseFloat(v), 0, 255);
const alphaOf = (v: string | undefined) => (v === undefined ? 1 : clamp(v.endsWith('%') ? parseFloat(v) / 100 : parseFloat(v), 0, 1));

/** A hex or `rgb()`/`rgba()` colour as its channels and alpha; anything else `undefined`. */
function parseRgb(color: string): { r: number; g: number; b: number; a: number } | undefined {
  const hex = ANY_HEX.exec(color);
  if (hex && hex[1] !== undefined) {
    const h = hex[1].length <= 4 ? hex[1].split('').map((c) => c + c).join('') : hex[1];
    const n = (i: number) => parseInt(h.slice(i, i + 2), 16);
    return { r: n(0), g: n(2), b: n(4), a: h.length === 8 ? round(n(6) / 255, 3) : 1 };
  }
  const fn = RGB_FN.exec(color);
  if (fn) return { r: round(channel(fn[1]!), 2), g: round(channel(fn[2]!), 2), b: round(channel(fn[3]!), 2), a: alphaOf(fn[4]) };
  return undefined;
}

/**
 * `color` at `alpha` (0..1) of its own opacity. A hex (`#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa`)
 * or `rgb()`/`rgba()` becomes `rgba(r, g, b, a)`, a colour that already has an alpha keeping it
 * (multiplied); anything else (`var(--x)`, a named colour, `oklch()`) becomes
 * `color-mix(in srgb, <color> <alpha>%, transparent)`, which CSS resolves the same way. Never the
 * colour passed through opaque.
 */
export function withAlpha(color: string, alpha: number): string {
  const c = color.trim();
  const rgb = parseRgb(c);
  if (rgb) return `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, ${rgb.a === 1 ? alpha : round(alpha * rgb.a, 3)})`;
  return `color-mix(in srgb, ${c} ${round(alpha * 100, 2)}%, transparent)`;
}

/**
 * `#rrggbb` mixed with black, `keep` (0..1) of the colour kept: CSS's
 * `color-mix(in srgb, c keep%, black)`, rounded to `#rrggbb`. How a brand accent gets its
 * `accent-fill-shadow` (the palettes' own were made the same way, at 0.72). Any other value is
 * passed through as it is.
 */
export function shade(color: string, keep: number): string {
  const m = HEX.exec(color);
  if (!m || m[1] === undefined) return color;
  const int = parseInt(m[1], 16);
  const ch = (shift: number) => Math.round(((int >> shift) & 255) * keep).toString(16).padStart(2, '0');
  return `#${ch(16)}${ch(8)}${ch(0)}`;
}

/** The radius tokens for a base radius: `--radius` and its ×1.5, ×2 and ×2.5 steps. */
export function radiusScale(base: number): Record<'radius' | 'radius-lg' | 'radius-xl' | 'radius-2xl', string> {
  return {
    'radius': `${Math.round(base)}px`,
    'radius-lg': `${Math.round(base * 1.5)}px`,
    'radius-xl': `${Math.round(base * 2)}px`,
    'radius-2xl': `${Math.round(base * 2.5)}px`,
  };
}

interface GlowLayer {
  geo: string;
  alpha: number;
}

/**
 * The glow's geometry and strength per theme. The dark glow is directional, not a halo: `0 0 20px`
 * rendered an omnidirectional neon ring around every primary button. A downward-offset,
 * negative-spread ambient reads as the button sitting on the page, lit from above.
 */
const GLOW: Record<ThemeMode, { normal: GlowLayer[]; strong: GlowLayer[] }> = {
  dark: {
    normal: [{ geo: '0 4px 14px -6px', alpha: 0.45 }],
    strong: [{ geo: '0 8px 22px -6px', alpha: 0.55 }],
  },
  light: {
    normal: [
      { geo: '0 2px 6px -2px', alpha: 0.28 },
      { geo: '0 12px 24px -14px', alpha: 0.34 },
    ],
    strong: [
      { geo: '0 3px 8px -2px', alpha: 0.34 },
      { geo: '0 16px 32px -14px', alpha: 0.42 },
    ],
  },
};

/**
 * A shadow that draws nothing. Used for `flat` rather than `none` because consumers put the glow
 * in a list (`box-shadow: var(--shadow-sm), var(--shadow-glow)`), and `none` inside a list makes
 * the whole declaration invalid.
 */
export const NO_SHADOW = '0 0 0 transparent';

/**
 * `--shadow-glow` and `--shadow-glow-strong` for one theme: tinted from `accentFill` for `glow`,
 * the neutral shadows for `soft`, nothing for `flat`.
 */
export function glowShadows(
  elevation: Elevation,
  accentFill: string,
  mode: ThemeMode,
): Record<'shadow-glow' | 'shadow-glow-strong', string> {
  if (elevation === 'flat') return { 'shadow-glow': NO_SHADOW, 'shadow-glow-strong': NO_SHADOW };
  if (elevation === 'soft') return { 'shadow-glow': 'var(--shadow-sm)', 'shadow-glow-strong': 'var(--shadow-md)' };
  const compose = (layers: GlowLayer[]) => layers.map((l) => `${l.geo} ${withAlpha(accentFill, l.alpha)}`).join(', ');
  return { 'shadow-glow': compose(GLOW[mode].normal), 'shadow-glow-strong': compose(GLOW[mode].strong) };
}
