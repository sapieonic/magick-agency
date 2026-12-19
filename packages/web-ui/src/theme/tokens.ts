/**
 * The colour token contract (B29, docs/theming.md).
 *
 * Every palette defines every name below, once for the dark theme and once for the light, and
 * nothing else: a palette that leaves one out, or adds one that is not here, fails `pnpm lint`
 * (`Tokens` is a closed record). The emitter (`css.ts`) writes each one as a CSS custom property,
 * `--<name>`, on `:root` (dark) and `[data-theme='light']` (light).
 *
 * Names say what a colour is FOR, never what colour it is (`--live`, not `--ember`; `--accent-gradient`,
 * not `--gradient-purple`), so a palette can change every value without a consumer reading wrong.
 *
 * A value is any CSS value that fits the property its consumers set: a colour, `none`, a gradient,
 * a shadow list, or `var(--<another contract token>)`. Tokens a consumer puts in `background-image`
 * or clips text with (`*-gradient`, `page-wash`, `gradient-surface`) must stay valid images: write a
 * solid as `linear-gradient(c, c)`, and "nothing" as `none`.
 *
 * This file is plain data with no imports, so a Node script can load it (and every palette) without
 * a bundler: the mobile app's colours are generated from the same source (`tooling/palette-dart.mjs`).
 *
 * Not palette data, and so not here:
 * - radius and elevation: the palette's `shape` (radius scale and the accent glow are derived from it);
 * - the India tricolour (`--tricolor-*`): a flag's colours are not a matter of palette; they live in
 *   `global.css` with the fonts, sidebar widths and the transition curve.
 */
export const TOKEN_GROUPS = {
  /**
   * The page and its surfaces, darkest to lightest in dark theme (a perceptually even ladder, so
   * hierarchy reads without borders). `bg-primary` is the page and the inputs; `bg-secondary` cards,
   * tables, panels and options; `bg-tertiary` secondary buttons, tracks, skeletons; `bg-elevated`
   * hover rows, popovers, the listen bar. `page-wash` is an image painted over the page colour on
   * `body` (`none` for a plain page).
   */
  ground: ['bg-primary', 'bg-secondary', 'bg-tertiary', 'bg-elevated', 'page-wash'],
  /**
   * The text ramp. `text-primary` body text and headings; `text-secondary` form labels and quieter
   * copy; `text-muted` hints, meta and chrome (the most-used token in the app). Each must read at
   * 4.5:1 or better on every ground step (`test/theme/contrast.test.ts`).
   */
  text: ['text-primary', 'text-secondary', 'text-muted'],
  /**
   * What the product is CALLED: links, the active nav item, focus, selection, the primary action.
   * - `accent`: the accent as TEXT or a line on the page (links, active tabs, focus outlines,
   *   checkbox borders on hover). Must read at 4.5:1 on the surfaces.
   * - `accent-hover`: links (`a`), chips' text, and the hover of accent text; also 4.5:1.
   * - `accent-subtle` / `accent-glow`: two strengths of accent tint for selected rows, chips and
   *   focus rings (backgrounds, not text).
   * - `accent-fill`: the colour of a FILLED control (primary button, checked checkbox, avatar);
   *   `on-accent` the label on it (4.5:1 on `accent-fill`). Any colour that reads on the fill: the
   *   checkbox tick is an SVG mask painted in `on-accent`, so it follows.
   * - `accent-fill-shadow`: the pressed edge under a raised `accent-fill` button (the station's
   *   brand button), the fill a shade darker, as `st-go-shadow` is `st-go`'s.
   * - `accent-gradient`: the accent as an image, behind `on-accent` (avatars, the station mark,
   *   login panels, the call quality bar, the confirm button).
   * - `button-primary-bg`: the `.btn-primary` fill (an accent gradient or `var(--accent-fill)`).
   * - `wordmark-gradient`: the product name drawn with `background-clip: text` (sidebars, sign-in).
   * - `gradient-surface`: a faint accent wash laid over a card's own background (`none` for flat).
   */
  accent: [
    'accent',
    'accent-hover',
    'accent-subtle',
    'accent-glow',
    'accent-fill',
    'on-accent',
    'accent-fill-shadow',
    'accent-gradient',
    'button-primary-bg',
    'wordmark-gradient',
    'gradient-surface',
  ],
  /**
   * What the platform is DOING, never what it is called: live dots (`LiveDot`), progress while a
   * campaign dials, the live call rows, the listen meter, the Insights live series. A live
   * indicator also owes a static signal, because reduced motion stops the pulse that tells it from
   * `warning` (`LiveDot` keeps a ring). Never a status, a validation or an error surface.
   * - `live`: the live colour as a dot, line or text on the page (4.5:1 on the surfaces).
   * - `live-subtle` / `live-faint`: tints for a row or pill that is live, under `text-primary`.
   * - `live-glow`: a live edge (the listen bar's top rule).
   * - `live-gradient`: a live progress fill, as an image.
   * - `live-fill` with `on-live`: a live chip, label on fill (4.5:1).
   */
  live: ['live', 'live-subtle', 'live-faint', 'live-glow', 'live-gradient', 'live-fill', 'on-live'],
  /**
   * Status, validation and errors. Luminance-matched to each other so a row of badges ranks by
   * meaning, not by hue. Each base colour is TEXT: 4.5:1 on `bg-secondary`, and on its own
   * `-subtle` tint (a badge, a banner, a call band) laid over `bg-primary` and over `bg-secondary`.
   * `danger-border` is the outline of `.btn-danger`.
   *
   * A status colour tuned as text is rarely a ground a label reads on, so the two statuses that
   * are ever FILLED have a fill and a label of their own (as `accent-fill` / `on-accent`):
   * - `danger-fill` with `on-danger`: a filled destructive control or count (`.btn-danger` on
   *   hover, the confirm button, hold-to-end, the live floor's help counts); `danger-fill-hover`
   *   its hover. `on-danger` reads 4.5:1 on both.
   * - `success-fill` with `on-success`: a filled go-ahead that is not the brand's (Start campaign,
   *   CS15). 4.5:1.
   */
  status: [
    'success',
    'success-subtle',
    'success-fill',
    'on-success',
    'warning',
    'warning-subtle',
    'danger',
    'danger-subtle',
    'danger-border',
    'danger-fill',
    'danger-fill-hover',
    'on-danger',
    'info',
    'info-subtle',
  ],
  /**
   * Rules and outlines. `border` cards, inputs and table heads; `border-light` table rows;
   * `border-strong` checkboxes, emphasised edges and the light scrollbar; `border-focus` an
   * input's focus border and focus rings.
   */
  border: ['border', 'border-light', 'border-strong', 'border-focus'],
  /**
   * The secondary button (`.btn-secondary`, and the few module buttons drawn as one: the campaign
   * header's actions, History), so every secondary action on screen has one look.
   * - `button-secondary-bg`: its ground; `button-secondary-text` its label (4.5:1 on that ground);
   *   `button-secondary-border` its 1px edge;
   * - `button-secondary-hover-bg`: its ground under the pointer (the label turns `text-primary`).
   * Each is usually a `var()` of a ground, text or border token.
   */
  control: ['button-secondary-bg', 'button-secondary-text', 'button-secondary-border', 'button-secondary-hover-bg'],
  /**
   * Categorical colours, kept apart from `live` and the status colours, so "orange the series" and
   * "orange the signal" never collapse.
   * - `series-1`, `series-2`, `series-3`: an ordered set for up to three things drawn side by side
   *   that must be told apart by anyone (Compare agents' three agent slots: blue, orange, aqua).
   *   Every pair is checked for colour blindness in each theme (CP1, docs/compare-agents.md), so
   *   the set is copied whole, never retuned one colour at a time; a palette that wants another set
   *   validates the three together.
   * - `teal`, `orange`: two named categories and series (Insights, the agent buckets, campaign
   *   performance; the supervisor role, soft-phone agents on the live floor). Named by hue, as a
   *   legend names them; a palette may retune them but keeps the hue family.
   */
  chart: ['series-1', 'series-2', 'series-3', 'teal', 'orange'],
  /**
   * Neutral shadows for anything that floats: cards in light theme, popovers, modals (overlays need
   * separation even in a flat palette). Two layers each, a tight contact shadow and a wide ambient.
   * `scrim` is the translucent wash over the page behind a dialog, a drawer or the phone menu (a
   * lighter one is a `color-mix` of it with `transparent`). The accent glow (`--shadow-glow`,
   * `--shadow-glow-strong`) is not here: it is derived from the palette's `shape.elevation` and
   * `accent-fill`.
   */
  elevation: ['shadow-sm', 'shadow-md', 'shadow-lg', 'scrim'],
  /**
   * The agent station's state colours (AS1, docs/agent-station/design-spec.md §1). One state, one
   * colour, on console and phone. `st-<state>` fills the full-width band, `-ink` is text on it,
   * `-soft` a pale tint for tiles and chips, `-deep` that colour as text on the page. A band and its
   * ink are the same in both themes (a band is read from across the floor); the tint and the text
   * colour follow the theme. `st-go` / `st-stop` are the go-forward and stop buttons, `-ink` the
   * label on each (4.5:1) and `-shadow` the pressed edge under it; `st-break-shadow` the break
   * button's edge (its label is `st-break-ink`). `st-recording` is the "Recorded" dot on the
   * on-call band, one colour in both themes as the band is.
   */
  station: [
    'st-start', 'st-start-ink', 'st-start-soft', 'st-start-deep',
    'st-ready', 'st-ready-ink', 'st-ready-soft', 'st-ready-deep',
    'st-coming', 'st-coming-ink', 'st-coming-soft', 'st-coming-deep',
    'st-oncall', 'st-oncall-ink', 'st-oncall-soft', 'st-oncall-deep',
    'st-happened', 'st-happened-ink', 'st-happened-soft', 'st-happened-deep',
    'st-break', 'st-break-ink', 'st-break-soft', 'st-break-deep',
    'st-over', 'st-over-ink', 'st-over-soft', 'st-over-deep',
    'st-problem', 'st-problem-ink', 'st-problem-soft', 'st-problem-deep',
    'st-quiet', 'st-quiet-ink', 'st-quiet-soft', 'st-quiet-deep',
    'st-go', 'st-go-ink', 'st-go-shadow',
    'st-stop', 'st-stop-ink', 'st-stop-shadow',
    'st-break-shadow',
    'st-recording',
  ],
} as const;

export type TokenGroup = keyof typeof TOKEN_GROUPS;

/** One colour token's name, without the leading `--`. */
export type TokenName = (typeof TOKEN_GROUPS)[TokenGroup][number];

/** Every contract token, in contract order (the order the emitter writes them). */
export const TOKEN_NAMES: readonly TokenName[] = (Object.values(TOKEN_GROUPS) as readonly (readonly TokenName[])[]).flat();

/** One theme's values: every contract token, and nothing else. */
export type Tokens = Readonly<Record<TokenName, string>>;

/**
 * How the accent lifts off the page.
 * `glow`: an accent-tinted shadow under primary buttons; `soft`: the neutral `shadow-sm`/`shadow-md`;
 * `flat`: none.
 */
export type Elevation = 'flat' | 'soft' | 'glow';

/**
 * How a disabled control looks.
 * `fade`: the control as it is, at 40% opacity (classic); `quiet`: a filled control loses its
 * fill and reads as a blank: the tertiary ground, muted text and a plain rule, at full opacity, so
 * its label stays legible (4.5:1, `text-muted` on `bg-tertiary`) while it plainly does nothing.
 * `applyPalette` puts it on `<html data-disabled-style>`, which `global.css` and the station's
 * buttons read.
 */
export type DisabledStyle = 'fade' | 'quiet';

/** A palette's non-colour character. */
export interface PaletteShape {
  /** Base corner radius in px; `--radius-lg`, `-xl`, `-2xl` are ×1.5, ×2, ×2.5 of it. */
  readonly radius: number;
  readonly elevation: Elevation;
  readonly disabled: DisabledStyle;
}

/**
 * One palette: plain data, loadable by Node without a bundler (its file may only `import type`).
 * `id` is what a brand pack's `palette` names.
 */
export interface Palette {
  readonly id: string;
  /** A human name, for docs and any future picker. */
  readonly name: string;
  /** One line on the palette's character. */
  readonly description: string;
  readonly shape: PaletteShape;
  readonly dark: Tokens;
  readonly light: Tokens;
}

export type ThemeMode = 'dark' | 'light';
export const THEME_MODES: readonly ThemeMode[] = ['dark', 'light'];
