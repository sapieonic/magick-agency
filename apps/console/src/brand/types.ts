import type { Elevation, PaletteId } from '@magick-agency/web-ui/theme';

/**
 * Optional accent override, laid over the palette's accent family (B29). Prefer `#rrggbb`
 * hex so the subtle/glow/focus variants can be alpha-derived from the value; any valid CSS
 * color is accepted, but non-hex values are used as-is for those derived variants (no alpha
 * applied). The accent is used as text AND as the fill under white labels, so pick one that
 * reads at 4.5:1 both ways.
 */
export interface BrandColors {
  /** Primary brand color (dark theme). */
  accent: string;
  /** Hover/active accent (dark theme). */
  accentHover: string;
  /** Optional light-theme accent. Falls back to `accent` when omitted. */
  accentLight?: string;
  /** Optional light-theme hover accent. Falls back to `accentHover` when omitted. */
  accentLightHover?: string;
}

/** Corner-radius feel. A preset, or a base radius in px (the lg/xl/2xl scale is
 *  derived from it). Unset = the palette's radius. */
export type BrandRadius = 'sharp' | 'default' | 'soft' | number;

/** Surface depth treatment for the accent glow on buttons/cards.
 *  `glow` = an accent-tinted shadow, `soft` = a neutral shadow, `flat` = none. */
export type BrandElevation = Elevation;

/** Optional non-color style levers, laid over the palette's `shape`. All optional: an
 *  absent field leaves the palette's own choice in force. */
export interface BrandStyle {
  /** Corner radius across the app. Default: the palette's `shape.radius`. */
  radius?: BrandRadius;
  /** Accent glow/elevation treatment. Default: the palette's `shape.elevation`. */
  elevation?: BrandElevation;
  /** Angle (deg) of the accent gradient built from the brand's `colors` (avatars, panels,
   *  gradient buttons). Default: 135. No effect without `colors`. */
  gradientAngle?: number;
  /** Render primary buttons as a solid `--accent-fill` instead of the palette's
   *  `button-primary-bg`. Default: false. */
  flatButtons?: boolean;
}

export interface Brand {
  /** Stable brand id — the `brands/<id>` folder slug, set from `VITE_BRAND` at
   *  build time. Machine-friendly (validated slug); used for attribution such as
   *  the `x-mgkvc-originator` header. */
  id: string;
  /** Full product name, e.g. "Magick Agency". */
  name: string;
  /** Compact label for tight spots, e.g. "MA". Also the text of the brand mark. */
  shortName: string;
  /** Optional marketing tagline. */
  tagline?: string;
  /** Optional brand mark image, a root path into the pack's `public/` (e.g. `/logo.png`).
   *  Unset = the mark is a text tile with `shortName`. */
  logo?: string;
  /** Optional favicon, a root path into the pack's `public/` (e.g. `/favicon.png`).
   *  Unset = an empty favicon (`data:,`), so browsers do not request `/favicon.ico`. */
  favicon?: string;
  /*
   * Decision B17: there is no `promotions` flag; the console has no
   * promotional UI (such as a login "free credits" banner).
   */
  /** The palette this brand runs on (`packages/web-ui/src/theme/palettes/`, B29). Unset = the
   *  default palette (`DEFAULT_PALETTE_ID`). */
  palette?: PaletteId;
  /** Optional non-color style levers (corner radius, elevation, etc.). */
  style?: BrandStyle;
  /** Optional accent override. Unset = the palette's own accent. */
  colors?: BrandColors;
}
