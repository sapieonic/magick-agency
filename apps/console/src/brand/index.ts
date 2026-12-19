import {
  DEFAULT_PALETTE_ID,
  BRAND_STYLE_ID,
  DARK_SELECTOR,
  LIGHT_SELECTOR,
  getPalette,
  glowShadows,
  radiusScale,
  shade,
  withAlpha,
  type Elevation,
  type Palette,
  type ThemeMode,
} from '@magick-agency/web-ui/theme';
import type { Brand, BrandStyle } from './types';

/** The active whitelabel brand, injected at build time (see vite.config.ts). */
export const brand: Brand = __BRAND__;

/** The id of the palette the active brand runs on (B29). */
export function brandPaletteId(b: Brand = brand): string {
  return b.palette ?? DEFAULT_PALETTE_ID;
}

/** How much of the accent its pressed edge keeps (`accent-fill-shadow`): the fill a shade darker. */
const FILL_SHADOW_KEEP = 0.72;

/** Per-theme alphas for the accent tints derived from a brand accent. They reproduce the
 *  classic palette's accent family exactly from its accent (`brand/index.test.ts` pins it). */
const ALPHA: Record<ThemeMode, { subtle: number; glow: number; focus: number }> = {
  dark: { subtle: 0.12, glow: 0.25, focus: 0.5 },
  light: { subtle: 0.1, glow: 0.14, focus: 0.36 },
};

/** Named corner-radius presets → base radius in px (lg/xl/2xl derive from it). */
const RADIUS_PRESETS: Record<string, number> = { sharp: 2, default: 8, soft: 14 };
const DEFAULT_GRADIENT_ANGLE = 135;

function resolveRadiusBase(radius: BrandStyle['radius']): number | undefined {
  if (typeof radius === 'number' && radius >= 0) return radius;
  if (typeof radius === 'string') return RADIUS_PRESETS[radius];
  return undefined;
}

function decls(entries: Record<string, string>): string {
  return Object.entries(entries).map(([name, value]) => `--${name}:${value};`).join('');
}

/** What the brand overrides in one theme: the accent family when it has colours, the glow when
 *  it has colours or an elevation of its own. Empty when it overrides nothing. */
function themeBlock(b: Brand, palette: Palette, mode: ThemeMode): string {
  const s = b.style ?? {};
  const elevation: Elevation = s.elevation ?? palette.shape.elevation;
  let out = '';
  let glowFrom: string | undefined;
  if (b.colors) {
    const accent = mode === 'dark' ? b.colors.accent : (b.colors.accentLight ?? b.colors.accent);
    const hover = mode === 'dark' ? b.colors.accentHover : (b.colors.accentLightHover ?? b.colors.accentHover);
    const a = ALPHA[mode];
    const angle = typeof s.gradientAngle === 'number' ? s.gradientAngle : DEFAULT_GRADIENT_ANGLE;
    out += decls({
      'accent': accent,
      'accent-hover': hover,
      'accent-subtle': withAlpha(accent, a.subtle),
      'accent-glow': withAlpha(accent, a.glow),
      'border-focus': withAlpha(accent, a.focus),
      'accent-fill': accent,
      'accent-fill-shadow': shade(accent, FILL_SHADOW_KEEP),
      'accent-gradient': `linear-gradient(${angle}deg, ${accent}, ${hover})`,
    });
    glowFrom = accent;
  } else if (s.elevation !== undefined) {
    glowFrom = palette[mode]['accent-fill'];
  }
  if (glowFrom !== undefined) out += decls(glowShadows(elevation, glowFrom, mode));
  return out;
}

/** Theme-independent overrides: the radius scale and the flat-button fill, when the brand sets them. */
function rootStyleBlock(b: Brand): string {
  const s = b.style ?? {};
  const base = resolveRadiusBase(s.radius);
  return (
    (base !== undefined ? decls(radiusScale(base)) : '') +
    (s.flatButtons === true ? '--button-primary-bg:var(--accent-fill);' : '')
  );
}

/**
 * Width (px) the expanded sidebar needs so the brand wordmark fits on one line
 * at its 18px display size, clamped to a sane range. Short names keep the
 * default 240px; long ones (e.g. "Samarthya Connect") widen the rail. Derived
 * from an average glyph advance — exact enough for layout, with the wordmark's
 * ellipsis as a final safety net beyond the cap.
 */
export function brandSidebarWidth(b: Brand = brand): number {
  const FONT_PX = 18;
  const AVG_ADVANCE = 0.55; // em, for the 800-weight display face
  const wordmark = b.name.length * AVG_ADVANCE * FONT_PX;
  const chrome = 28 /* logo mark */ + 8 /* gap */ + 32 /* h-padding */ + 28 /* breathing room */;
  return Math.min(320, Math.max(240, Math.ceil(wordmark + chrome)));
}

/** Set the brand-derived `--sidebar-width` layout token on the document root. */
export function applyBrandLayout(b: Brand = brand): void {
  document.documentElement.style.setProperty('--sidebar-width', `${brandSidebarWidth(b)}px`);
}

/**
 * The brand pack's overrides of the palette (B29), as CSS: only what the brand states. Its
 * `colors` replace the palette's accent family (accent, hover, tints, focus, fill, gradient) and
 * tint the glow; its `style` levers replace the palette's radius, elevation and primary-button
 * fill. A brand that states none of these emits an empty string, and the palette stands as it is.
 * `:root` is the dark theme, `[data-theme='light']` the light one (rules written only when non-empty).
 */
export function brandCss(b: Brand = brand): string {
  const palette = getPalette(brandPaletteId(b));
  const root = themeBlock(b, palette, 'dark') + rootStyleBlock(b);
  const light = themeBlock(b, palette, 'light');
  return (root ? `${DARK_SELECTOR}{${root}}` : '') + (light ? `${LIGHT_SELECTOR}{${light}}` : '');
}

/**
 * Apply the active brand's overrides by writing {@link brandCss} into a `<style
 * id="brand-accent">` at the end of `<head>`, after the palette's `<style id="palette">`, so the
 * brand wins where it says something. A `<style>` rather than inline `documentElement` styles so
 * the light-theme rule still takes part in the cascade (inline styles would beat
 * `[data-theme='light']` and freeze light mode to the dark accent). Idempotent: reuses the same
 * element on repeat calls. Call after `applyPalette`.
 */
export function applyBrandColors(b: Brand = brand): void {
  let el = document.getElementById(BRAND_STYLE_ID) as HTMLStyleElement | null;
  if (!el) {
    el = document.createElement('style');
    el.id = BRAND_STYLE_ID;
    document.head.appendChild(el);
  }
  el.textContent = brandCss(b);
}
