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
 * a bundler: the mobile app's tokens are to be generated from the same source.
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
   *   `on-accent` the label on it (4.5:1 on `accent-fill`). The checkbox tick is a white SVG, so
   *   `on-accent` should be white or near it.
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
   * meaning, not by hue. Each base colour reads at 4.5:1 on `bg-secondary`; `-subtle` is its badge
   * tint; `danger-hover` the filled danger button's hover; `danger-border` the outline of
   * `.btn-danger`.
   */
  status: [
    'success',
    'success-subtle',
    'warning',
    'warning-subtle',
    'danger',
    'danger-hover',
    'danger-subtle',
    'danger-border',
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
   * Categorical colours: chart series used positionally beside each other (Insights, the agent
   * buckets, campaign performance) and a few categories (the supervisor role, soft-phone agents on
   * the live floor). The one group named by hue, as a legend names a series; a palette may retune
   * them but keeps the hue family. Kept apart from `live` and the status colours, so "orange the
   * series" and "orange the signal" never collapse.
   */
  chart: ['teal', 'orange'],
  /**
   * Neutral shadows for anything that floats: cards in light theme, popovers, modals (overlays need
   * separation even in a flat palette). Two layers each, a tight contact shadow and a wide ambient.
   * The accent glow (`--shadow-glow`, `--shadow-glow-strong`) is not here: it is derived from the
   * palette's `shape.elevation` and `accent-fill`.
   */
  elevation: ['shadow-sm', 'shadow-md', 'shadow-lg'],
  /**
   * The agent station's state colours (AS1, docs/agent-station/design-spec.md §1). One state, one
   * colour, on console and phone. `st-<state>` fills the full-width band, `-ink` is text on it,
   * `-soft` a pale tint for tiles and chips, `-deep` that colour as text on the page. A band and its
   * ink are the same in both themes (a band is read from across the floor); the tint and the text
   * colour follow the theme. `st-go` / `st-stop` (with their `-shadow`s) are the go-forward and stop
   * buttons, `st-break-shadow` the break button's.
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
    'st-go', 'st-go-shadow',
    'st-stop', 'st-stop-shadow',
    'st-break-shadow',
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

/** A palette's non-colour character. */
export interface PaletteShape {
  /** Base corner radius in px; `--radius-lg`, `-xl`, `-2xl` are ×1.5, ×2, ×2.5 of it. */
  readonly radius: number;
  readonly elevation: Elevation;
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
