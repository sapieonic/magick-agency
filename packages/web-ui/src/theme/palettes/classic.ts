import type { Palette } from '../tokens.ts';

/**
 * Classic: the look before Newsprint (violet accent with a glow, an orange "live" hue, on a
 * near-black ground), value for value, so rolling back is one word in the brand pack
 * (`"palette": "classic"`). Do not retune these values; add a palette instead. Its known contrast
 * shortfalls are listed, not fixed, in `test/theme/contrast.test.ts`.
 *
 * The notes below are the reasoning these values were reached by, kept with them.
 */
export const classic: Palette = {
  id: 'classic',
  name: 'Classic',
  description: 'Violet accent with a soft glow and an orange live hue on a near-black ground.',
  shape: { radius: 8, elevation: 'glow', disabled: 'fade' },
  dark: {
    /* Neutral ladder. Lifted off pure black (#0a0a0f crushed to black on OLED, so the first
       elevation step was invisible) and de-tinted: blue now leads red by ~5 rather than ~14,
       leaving the brand accent as the only saturated thing on screen. Steps are perceptually even
       so hierarchy reads without borders. */
    'bg-primary': '#0c0c11',
    'bg-secondary': '#131318',
    'bg-tertiary': '#1a1a21',
    'bg-elevated': '#212128',
    'page-wash': 'none',
    /* Text ramp. Primary steps back from near-white (pure white on a dark base is fatiguing over a
       long session); secondary and muted lose their violet cast and gain contrast. --text-muted is
       the most-used token in the app (hints, meta, secondary chrome), so lifting it was the single
       biggest legibility win; form labels moved off it entirely, onto --text-secondary. */
    'text-primary': '#f1f1f5',
    'text-secondary': '#b4b4c2',
    'text-muted': '#8a8a9c',
    'accent': '#7c5cfc',
    'accent-hover': '#9b82ff',
    'accent-subtle': 'rgba(124, 92, 252, 0.12)',
    'accent-glow': 'rgba(124, 92, 252, 0.25)',
    'accent-fill': '#7c5cfc',
    'on-accent': '#ffffff',
    /* The pressed edge under a raised accent button: the fill mixed 72% with black. */
    'accent-fill-shadow': '#5942b5',
    /* What the console rendered before B29: its brand pack laid `linear-gradient(135deg, accent,
       accent-hover)` over global.css's own gradient at run time, so this is the accent pair, not
       global.css's fallback (#7c5cfc → #b982ff, never shown in the console). The super-admin
       console, which had no brand pack and showed that fallback, shifts slightly in classic. */
    'accent-gradient': 'linear-gradient(135deg, #7c5cfc, #9b82ff)',
    /* Primary-button fill: the accent gradient; a brand's `style.flatButtons` overrides it to a
       solid fill. */
    'button-primary-bg': 'var(--accent-gradient)',
    'wordmark-gradient': 'var(--accent-gradient)',
    /* Accent-only. The teal second stop made this wash a second brand hue competing with the
       accent, and it did not follow whitelabel accents. */
    'gradient-surface': 'linear-gradient(135deg, rgba(124, 92, 252, 0.06), transparent 70%)',

    /* ── Live (was "ember") ───────────────────────────────────────────────────────────────────
       A second, fixed hue beside the accent: live colours what the platform is DOING, never what
       it is CALLED. So it gets only what is literally in motion: live indicators, progress fills,
       the primary chart series. The mark, the wordmark, nav, avatars, links, labels and tabs stay
       on the accent; every status, validation and error surface stays on danger / warning.

       That last rule is load-bearing here, because the hues are close: this orange sits at 50deg
       and warning at 75deg, the narrowest pair in the palette, so hue alone will not separate them
       at badge size. What does: LIVE ALWAYS MOVES, WARNING NEVER DOES. A pulsing dot is live; a
       static triangle is warning. Widening the gap by pushing warning toward yellow was tried and
       rejected: it drops light-theme warning to 3.37:1, under AA.

       But motion is not always available. The reduced-motion block in global.css is a global `*`
       kill-switch, so for a reader who prefers reduced motion nothing moves, and live and warning
       are left 25deg apart with no other distinction. So a live indicator owes a STATIC signal too:
       `LiveDot` (web-ui components) keeps a persistent ring under reduced motion, as
       `AgentConsolePage.module.css` and `StateRail.module.css` do for their own indicators.

       Measured, not eyeballed: #fa8231 is oklch(0.730 0.171 50) and reads 7.32:1 on bg-secondary,
       the more legible of the two brand hues (accent-hover manages 6.20).

       Not to be confused with `orange`, a chart series used positionally beside teal: the two land
       inches apart inside a chart card, and keeping them separate keeps "orange the series" and
       "orange the signal" tellable apart. */
    'live': '#fa8231',
    'live-subtle': 'rgba(250, 130, 49, 0.13)',
    'live-faint': 'rgba(250, 130, 49, 0.06)',
    'live-glow': 'rgba(250, 130, 49, 0.5)',
    'live-gradient': 'linear-gradient(135deg, #c65100, #fa8231)',
    'live-fill': 'rgba(250, 130, 49, 0.13)',
    'on-live': '#fa8231',
    /* Semantics are luminance-matched to each other: previously mint success read far brighter
       than red danger, so a row of status badges ranked itself by hue instead of by meaning. */
    'success': '#3fcf9e',
    'success-subtle': 'rgba(63, 207, 158, 0.12)',
    /* Start campaign's green: success mixed 62% with black, so white reads on it (4.83). */
    'success-fill': '#278062',
    'on-success': '#ffffff',
    'warning': '#e8a63f',
    'warning-subtle': 'rgba(232, 166, 63, 0.12)',
    'danger': '#ef6b6b',
    'danger-subtle': 'rgba(239, 107, 107, 0.12)',
    'danger-border': 'rgba(239, 107, 107, 0.22)',
    /* A filled danger control is the coral itself with the card colour knocked out of it as the
       label (6.16; 4.85 on the hover): white on this coral is about 3:1. */
    'danger-fill': '#ef6b6b',
    'danger-fill-hover': '#e05252',
    'on-danger': '#131318',
    'info': '#56b8f0',
    'info-subtle': 'rgba(86, 184, 240, 0.12)',
    'border': 'rgba(255, 255, 255, 0.08)',
    'border-light': 'rgba(255, 255, 255, 0.045)',
    'border-strong': 'rgba(255, 255, 255, 0.14)',
    'border-focus': 'rgba(124, 92, 252, 0.5)',
    /* The secondary button: the tray ground with a hairline, its label one step back. */
    'button-secondary-bg': 'var(--bg-tertiary)',
    'button-secondary-text': 'var(--text-secondary)',
    'button-secondary-border': 'var(--border)',
    'button-secondary-hover-bg': 'var(--bg-elevated)',
    /* Compare agents' three agent slots (CP1): checked together for colour blindness in each
       theme; copy the set whole, never retune one. */
    'series-1': '#3987e5',
    'series-2': '#d95926',
    'series-3': '#199e70',
    'teal': '#14b8a6',
    'orange': '#f97316',
    /* Two-layer shadows: a tight contact shadow plus a wide, offset ambient. A single soft blur
       reads as fog; the contact layer is what makes a surface look like it is resting on the page
       rather than floating over it. */
    'shadow-sm': '0 1px 2px rgba(0, 0, 0, 0.4)',
    'shadow-md': '0 2px 4px rgba(0, 0, 0, 0.3), 0 8px 20px -6px rgba(0, 0, 0, 0.45)',
    'shadow-lg': '0 4px 8px rgba(0, 0, 0, 0.3), 0 20px 40px -12px rgba(0, 0, 0, 0.55)',
    'scrim': 'rgba(0, 0, 0, 0.6)',
    'st-start': '#2d3047', 'st-start-ink': '#ffffff', 'st-start-soft': '#23253a', 'st-start-deep': '#c9cbe0',
    'st-ready': '#077461', 'st-ready-ink': '#ffffff', 'st-ready-soft': '#0e2b26', 'st-ready-deep': '#3fcf9e',
    'st-coming': '#0a6fae', 'st-coming-ink': '#ffffff', 'st-coming-soft': '#0d2636', 'st-coming-deep': '#56b8f0',
    'st-oncall': '#1d4fb8', 'st-oncall-ink': '#ffffff', 'st-oncall-soft': '#131f3d', 'st-oncall-deep': '#8fb0ff',
    'st-happened': '#6a4de4', 'st-happened-ink': '#ffffff', 'st-happened-soft': '#1f1a3a', 'st-happened-deep': '#b9a8ff',
    'st-break': '#f0b548', 'st-break-ink': '#2e1d00', 'st-break-soft': '#32270f', 'st-break-deep': '#e8a63f',
    'st-over': '#c2410c', 'st-over-ink': '#ffffff', 'st-over-soft': '#36190c', 'st-over-deep': '#ff9a6b',
    'st-problem': '#be3440', 'st-problem-ink': '#ffffff', 'st-problem-soft': '#371418', 'st-problem-deep': '#ef6b6b',
    'st-quiet': '#4a5165', 'st-quiet-ink': '#ffffff', 'st-quiet-soft': '#1f2128', 'st-quiet-deep': '#b4b4c2',
    'st-go': '#077461', 'st-go-ink': '#ffffff', 'st-go-shadow': '#05574a',
    'st-stop': '#be3440', 'st-stop-ink': '#ffffff', 'st-stop-shadow': '#942631',
    'st-break-shadow': '#c98f22',
    /* The "Recorded" dot on the on-call band: a light red that stands out on every band, the same
       in both themes as the band is. */
    'st-recording': '#ff8f8f',
  },
  light: {
    /* De-blued: #f3f5fb / #e9edf6 read as cold paper. These sit near-neutral so white cards
       separate by shadow rather than by hue. */
    'bg-primary': '#f5f6f8',
    'bg-secondary': '#ffffff',
    'bg-tertiary': '#ebecf0',
    'bg-elevated': '#fafafc',
    /* A single, very faint accent wash from the top. The previous three-layer purple + teal radial
       gradient was a landing-page gesture: it tinted every page, fought the brand accent on
       whitelabels, and shifted the perceived colour of any card laid over it. */
    'page-wash': 'radial-gradient(120% 50% at 50% 0%, rgba(106, 77, 228, 0.045), transparent 70%)',
    'text-primary': '#17172b',
    'text-secondary': '#4a5165',
    'text-muted': '#697084',
    'accent': '#6a4de4',
    'accent-hover': '#5a40ce',
    'accent-subtle': 'rgba(106, 77, 228, 0.1)',
    'accent-glow': 'rgba(106, 77, 228, 0.14)',
    'accent-fill': '#6a4de4',
    'on-accent': '#ffffff',
    'accent-fill-shadow': '#4c37a4',
    /* The console's light pair as its brand pack rendered it (see dark): global.css's fallback,
       #7255ea → #9a7cff, left white at 3.13:1 on its light end. */
    'accent-gradient': 'linear-gradient(135deg, #6a4de4, #5a40ce)',
    'button-primary-bg': 'var(--accent-gradient)',
    'wordmark-gradient': 'var(--accent-gradient)',
    'gradient-surface': 'linear-gradient(135deg, rgba(106, 77, 228, 0.05), transparent 70%)',
    /* Live, light. A bright orange fails AA on white, so light live is a burnt orange rather than
       the dark board's hue: #bd4f05 is oklch(0.563 0.158 45) and measures 4.90:1 on white and
       4.53:1 on bg-primary, both clear AA. The gradient runs #cf6117 -> #bd4f05, dark -> light in
       the same direction as it does in dark theme. */
    'live': '#bd4f05',
    'live-subtle': 'rgba(189, 79, 5, 0.1)',
    'live-faint': 'rgba(189, 79, 5, 0.05)',
    'live-glow': 'rgba(189, 79, 5, 0.34)',
    'live-gradient': 'linear-gradient(135deg, #cf6117, #bd4f05)',
    'live-fill': 'rgba(189, 79, 5, 0.1)',
    'on-live': '#bd4f05',
    /* Luminance-matched against white: #0ea5e9 was too light to read and #dc3545 too dark, so
       info whispered while danger shouted. */
    'success': '#0f9b80',
    'success-subtle': 'rgba(15, 155, 128, 0.1)',
    'success-fill': '#09604f',
    'on-success': '#ffffff',
    'warning': '#b8801c',
    'warning-subtle': 'rgba(184, 128, 28, 0.1)',
    /* Kept at >=4.5:1 on white (4.67). An earlier softening to #d64550 measured 4.35 and quietly
       dropped danger below AA: the most-used semantic in the app, so the softening is not worth
       the contrast. */
    'danger': '#d03f4b',
    'danger-subtle': 'rgba(208, 63, 75, 0.09)',
    'danger-border': 'rgba(208, 63, 75, 0.22)',
    'danger-fill': '#d03f4b',
    'danger-fill-hover': '#bf3742',
    'on-danger': '#ffffff',
    'info': '#0b8fd4',
    'info-subtle': 'rgba(11, 143, 212, 0.1)',
    'border': 'rgba(84, 94, 126, 0.16)',
    'border-light': 'rgba(84, 94, 126, 0.08)',
    'border-strong': 'rgba(84, 94, 126, 0.24)',
    'border-focus': 'rgba(106, 77, 228, 0.36)',
    /* The secondary button: the tray ground with a hairline, its label one step back. */
    'button-secondary-bg': 'var(--bg-tertiary)',
    'button-secondary-text': 'var(--text-secondary)',
    'button-secondary-border': 'var(--border)',
    'button-secondary-hover-bg': 'var(--bg-elevated)',
    'series-1': '#2a78d6',
    'series-2': '#eb6834',
    'series-3': '#1baf7a',
    'teal': '#0d9488',
    'orange': '#ea580c',
    /* Contact + ambient, same as dark. The old single wide blur with no contact layer left cards
       looking pasted onto the page. */
    'shadow-sm': '0 1px 2px rgba(28, 35, 60, 0.06), 0 2px 8px rgba(28, 35, 60, 0.04)',
    'shadow-md': '0 2px 6px rgba(28, 35, 60, 0.06), 0 12px 28px -8px rgba(28, 35, 60, 0.1)',
    'shadow-lg': '0 4px 10px rgba(28, 35, 60, 0.06), 0 24px 56px -16px rgba(28, 35, 60, 0.14)',
    'scrim': 'rgba(0, 0, 0, 0.6)',
    'st-start': '#2d3047', 'st-start-ink': '#ffffff', 'st-start-soft': '#eceef4', 'st-start-deep': '#2d3047',
    'st-ready': '#077461', 'st-ready-ink': '#ffffff', 'st-ready-soft': '#e1f4ef', 'st-ready-deep': '#06614f',
    'st-coming': '#0a6fae', 'st-coming-ink': '#ffffff', 'st-coming-soft': '#e2f1fb', 'st-coming-deep': '#085c91',
    'st-oncall': '#1d4fb8', 'st-oncall-ink': '#ffffff', 'st-oncall-soft': '#e6edfb', 'st-oncall-deep': '#1a45a0',
    'st-happened': '#6a4de4', 'st-happened-ink': '#ffffff', 'st-happened-soft': '#efebfd', 'st-happened-deep': '#5a40ce',
    'st-break': '#f0b548', 'st-break-ink': '#2e1d00', 'st-break-soft': '#fdf3dc', 'st-break-deep': '#7a4f06',
    'st-over': '#c2410c', 'st-over-ink': '#ffffff', 'st-over-soft': '#fde9df', 'st-over-deep': '#a33608',
    'st-problem': '#be3440', 'st-problem-ink': '#ffffff', 'st-problem-soft': '#fbe6e8', 'st-problem-deep': '#a82a36',
    'st-quiet': '#4a5165', 'st-quiet-ink': '#ffffff', 'st-quiet-soft': '#eceef2', 'st-quiet-deep': '#3d4356',
    'st-go': '#077461', 'st-go-ink': '#ffffff', 'st-go-shadow': '#05574a',
    'st-stop': '#be3440', 'st-stop-ink': '#ffffff', 'st-stop-shadow': '#942631',
    'st-break-shadow': '#c98f22',
    'st-recording': '#ff8f8f',
  },
};
