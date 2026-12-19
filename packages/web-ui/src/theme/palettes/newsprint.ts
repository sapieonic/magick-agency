import type { Palette } from '../tokens.ts';

/**
 * Newsprint (B29): black ink on white paper, one Klein blue for every action and link, and acid
 * lime kept for "live" alone, and only ever on black. Flat: no gradients (every image token is a
 * solid, `linear-gradient(c, c)`, or `none`), no coloured glows (`shape.elevation: 'flat'`);
 * neutral shadows stay for overlays, which need separation. Sharper corners (4 / 6 / 8 / 10 px)
 * and heavier rules: `border-strong` is close to the ink.
 *
 * Ratios below are WCAG contrast, measured by `test/theme/contrast.test.ts`.
 */
export const newsprint: Palette = {
  id: 'newsprint',
  name: 'Newsprint',
  description: 'Black ink on white paper, one Klein blue for actions and links, acid lime only for live.',
  shape: { radius: 4, elevation: 'flat', disabled: 'quiet' },
  dark: {
    /* Ink ground: four neutral steps with no tint, so the blue and the lime are the only colour on
       screen. Elevated is the lightest step, as hover rows and popovers sit above cards. */
    'bg-primary': '#0d0d0d',
    'bg-secondary': '#161616',
    'bg-tertiary': '#202020',
    'bg-elevated': '#292929',
    'page-wash': 'none',
    /* Paper-white text, warm by a hair; muted 4.7:1 on the lightest step. */
    'text-primary': '#f3f3f0',
    'text-secondary': '#bdbdb8',
    'text-muted': '#93938e',
    /* Klein blue #3352ff is the FILL (white on it 5.5:1); as text on ink it manages only 3.5:1, so
       links, active nav and focus use a lifted blue, #8fa2ff (6.8:1 on bg-tertiary). */
    'accent': '#8fa2ff',
    'accent-hover': '#b3c0ff',
    'accent-subtle': 'rgba(143, 162, 255, 0.12)',
    'accent-glow': 'rgba(143, 162, 255, 0.2)',
    'accent-fill': '#3352ff',
    'on-accent': '#ffffff',
    /* The pressed edge under the station's raised accent button: Klein a shade deeper. */
    'accent-fill-shadow': '#253bb8',
    'accent-gradient': 'linear-gradient(#3352ff, #3352ff)',
    'button-primary-bg': 'var(--accent-fill)',
    /* The name is set in ink, like a masthead, not in the accent. */
    'wordmark-gradient': 'linear-gradient(#f3f3f0, #f3f3f0)',
    'gradient-surface': 'none',
    /* Acid lime on ink: as a dot or text it reads 15:1; a live chip is a lime tint with lime text. */
    'live': '#c5ff2e',
    'live-subtle': 'rgba(197, 255, 46, 0.14)',
    'live-faint': 'rgba(197, 255, 46, 0.06)',
    'live-glow': 'rgba(197, 255, 46, 0.5)',
    'live-gradient': 'linear-gradient(#c5ff2e, #c5ff2e)',
    'live-fill': 'rgba(197, 255, 46, 0.12)',
    'on-live': '#c5ff2e',
    /* Success leans green rather than mint, away from the lime; warning is amber, away from it too. */
    'success': '#3fcf7e',
    'success-subtle': 'rgba(63, 207, 126, 0.12)',
    /* A filled go-ahead (Start campaign): a deeper green that carries white (5.0:1). */
    'success-fill': '#1a7f45',
    'on-success': '#ffffff',
    'warning': '#f0b13c',
    'warning-subtle': 'rgba(240, 177, 60, 0.12)',
    /* The coral as text lifted a step (#ff5a6a read 4.11 on its tint in a popover); 4.5:1 or
       better on its tint over every ground. */
    'danger': '#ff6b7a',
    'danger-subtle': 'rgba(255, 90, 106, 0.12)',
    'danger-border': 'rgba(255, 90, 106, 0.26)',
    /* The coral is text; a filled danger control is a pigment red under white (5.1:1), deeper on
       hover (5.9:1), as the Klein fill is to the lifted blue. */
    'danger-fill': '#d7193a',
    'danger-fill-hover': '#c8102e',
    'on-danger': '#ffffff',
    'info': '#5cb6ff',
    'info-subtle': 'rgba(92, 182, 255, 0.12)',
    /* Heavier rules than classic: a hairline at 12%, a strong rule at 30%. */
    'border': 'rgba(255, 255, 255, 0.12)',
    'border-light': 'rgba(255, 255, 255, 0.06)',
    'border-strong': 'rgba(255, 255, 255, 0.3)',
    'border-focus': '#8fa2ff',
    /* The secondary button is ruled, not filled: paper with an ink rule and an ink label, greyed
       under the pointer, so it never reads as the grey of a disabled control. */
    'button-secondary-bg': 'var(--bg-secondary)',
    'button-secondary-text': 'var(--text-primary)',
    'button-secondary-border': 'var(--border-strong)',
    'button-secondary-hover-bg': 'var(--bg-tertiary)',
    /* Compare agents' three agent slots (CP1): checked together for colour blindness in each
       theme; copy the set whole, never retune one. */
    'series-1': '#3987e5',
    'series-2': '#d95926',
    'series-3': '#199e70',
    'teal': '#14b8a6',
    'orange': '#f97316',
    'shadow-sm': '0 1px 2px rgba(0, 0, 0, 0.4)',
    'shadow-md': '0 2px 4px rgba(0, 0, 0, 0.3), 0 8px 20px -6px rgba(0, 0, 0, 0.45)',
    'shadow-lg': '0 4px 8px rgba(0, 0, 0, 0.3), 0 20px 40px -12px rgba(0, 0, 0, 0.55)',
    /* The wash behind a dialog or drawer. */
    'scrim': 'rgba(0, 0, 0, 0.6)',
    /* AS1's station states in Newsprint's own words (2026-12-19; docs/agent-station.md AS1),
       approved by Manas as built the same day: no violet, no slate, one blue per meaning. Each
       band and its ink are one value in both themes (read from across the floor); `-soft` and
       `-deep` follow the theme. Neighbours in the flow differ in lightness as well as hue (band
       L*: start 87, ready 61, coming 4, on call 72, what happened 35, break 76, over 46, problem
       36, quiet 24), so the flow reads without colour.
       - start: a paper band with ink (the day not begun); quiet: graphite with white (nothing to do).
       - ready: a bright green with ink (6.4:1), lighter than over and darker than break, its two
         neighbours that a colour-blind eye could take for it; go: the dark theme's filled go-ahead
         green (`success-fill`), #1a7f45 (white 5.0:1), one value in both themes.
       - coming: ink with lime, the palette's live chip (16:1): the one state the platform is doing.
         Live floor and the campaign's lists mark a ringing call with `-deep` and `-soft` (LF42).
       - on call: info's sky blue with ink (8.9:1), as Live floor's "On a call" chip is info.
       - what happened: the Klein fill (white 7.9:1), as Live floor's "Choosing outcome" is accent.
       - break: the warning amber with ink (10:1); over: red-orange with white (5.2:1); problem:
         the deeper pigment red (7.6:1), so it is darker than over; stop: the danger fill.
       - st-recording sits on the sky band: the deep red (3.5:1, a dot beside the word). */
    'st-start': '#d9d9d4', 'st-start-ink': '#0d0d0d', 'st-start-soft': '#222222', 'st-start-deep': '#d9d9d4',
    'st-ready': '#30a862', 'st-ready-ink': '#0d0d0d', 'st-ready-soft': '#10261a', 'st-ready-deep': '#3fcf7e',
    'st-coming': '#0d0d0d', 'st-coming-ink': '#c5ff2e', 'st-coming-soft': '#1e2609', 'st-coming-deep': '#c5ff2e',
    'st-oncall': '#5cb6ff', 'st-oncall-ink': '#0d0d0d', 'st-oncall-soft': '#0f2433', 'st-oncall-deep': '#5cb6ff',
    'st-happened': '#1f3bd6', 'st-happened-ink': '#ffffff', 'st-happened-soft': '#171c3d', 'st-happened-deep': '#8fa2ff',
    'st-break': '#f0b13c', 'st-break-ink': '#0d0d0d', 'st-break-soft': '#2d230e', 'st-break-deep': '#f0b13c',
    'st-over': '#c2410c', 'st-over-ink': '#ffffff', 'st-over-soft': '#331a0d', 'st-over-deep': '#ff9a6b',
    'st-problem': '#a80d26', 'st-problem-ink': '#ffffff', 'st-problem-soft': '#34141a', 'st-problem-deep': '#ff5a6a',
    'st-quiet': '#3a3a3a', 'st-quiet-ink': '#ffffff', 'st-quiet-soft': '#1e1e1e', 'st-quiet-deep': '#bdbdb8',
    'st-go': '#1a7f45', 'st-go-ink': '#ffffff', 'st-go-shadow': '#13603a',
    'st-stop': '#c8102e', 'st-stop-ink': '#ffffff', 'st-stop-shadow': '#a80d26',
    'st-break-shadow': '#b8862a',
    'st-recording': '#a80d26',
  },
  light: {
    /* Paper: an off-white page, white cards, a grey tray. Neutral, faintly warm. */
    'bg-primary': '#f3f3f0',
    'bg-secondary': '#ffffff',
    'bg-tertiary': '#e8e8e4',
    'bg-elevated': '#fafaf8',
    'page-wash': 'none',
    'text-primary': '#0d0d0d',
    'text-secondary': '#3a3a3a',
    'text-muted': '#5e5e5e',
    /* One Klein blue, deep enough to be text and fill at once: 6.4:1 on the grey tray, white on it
       7.9:1. */
    'accent': '#1f3bd6',
    'accent-hover': '#172ca3',
    'accent-subtle': 'rgba(31, 59, 214, 0.08)',
    'accent-glow': 'rgba(31, 59, 214, 0.14)',
    'accent-fill': '#1f3bd6',
    'on-accent': '#ffffff',
    'accent-fill-shadow': '#162a9a',
    'accent-gradient': 'linear-gradient(#1f3bd6, #1f3bd6)',
    'button-primary-bg': 'var(--accent-fill)',
    'wordmark-gradient': 'linear-gradient(#0d0d0d, #0d0d0d)',
    'gradient-surface': 'none',
    /* Lime cannot be read on paper, so on the page live is an olive (7.4:1 on white), and a live
       chip is the lime on an ink slug (16:1). */
    'live': '#3f5f00',
    'live-subtle': 'rgba(63, 95, 0, 0.12)',
    'live-faint': 'rgba(63, 95, 0, 0.06)',
    'live-glow': 'rgba(63, 95, 0, 0.55)',
    'live-gradient': 'linear-gradient(#3f5f00, #3f5f00)',
    'live-fill': '#0d0d0d',
    'on-live': '#c5ff2e',
    /* Status text on paper, each 4.5:1 or better on its own tint over the page (the badges and the
       app's call bands), not only on white: success 4.52, warning 4.55. */
    'success': '#117542',
    'success-subtle': 'rgba(17, 117, 66, 0.1)',
    'success-fill': '#117542',
    'on-success': '#ffffff',
    'warning': '#8d5b00',
    'warning-subtle': 'rgba(141, 91, 0, 0.1)',
    /* Text a step deeper than the fill (#c8102e read 4.20 on its tint over the grey tray). */
    'danger': '#bd0e2b',
    'danger-subtle': 'rgba(200, 16, 46, 0.08)',
    'danger-border': 'rgba(200, 16, 46, 0.26)',
    'danger-fill': '#c8102e',
    'danger-fill-hover': '#a80d26',
    'on-danger': '#ffffff',
    'info': '#0a6aa8',
    'info-subtle': 'rgba(10, 106, 168, 0.1)',
    'border': 'rgba(0, 0, 0, 0.14)',
    'border-light': 'rgba(0, 0, 0, 0.07)',
    'border-strong': 'rgba(13, 13, 13, 0.55)',
    'border-focus': '#1f3bd6',
    /* The secondary button is ruled, not filled: paper with an ink rule and an ink label, greyed
       under the pointer, so it never reads as the grey of a disabled control. */
    'button-secondary-bg': 'var(--bg-secondary)',
    'button-secondary-text': 'var(--text-primary)',
    'button-secondary-border': 'var(--border-strong)',
    'button-secondary-hover-bg': 'var(--bg-tertiary)',
    'series-1': '#2a78d6',
    'series-2': '#eb6834',
    'series-3': '#1baf7a',
    'teal': '#0d9488',
    'orange': '#ea580c',
    /* Neutral ink shadows, no tint. */
    'shadow-sm': '0 1px 2px rgba(13, 13, 13, 0.08)',
    'shadow-md': '0 2px 6px rgba(13, 13, 13, 0.08), 0 12px 28px -8px rgba(13, 13, 13, 0.14)',
    'shadow-lg': '0 4px 10px rgba(13, 13, 13, 0.08), 0 24px 56px -16px rgba(13, 13, 13, 0.2)',
    /* Paper dims to grey under a dialog, not to night. */
    'scrim': 'rgba(13, 13, 13, 0.45)',
    /* The station's bands as in dark (AS1); the tints are paper-pale and the text colours are the
       palette's own text values (success, the olive live, info, Klein, warning, danger). */
    'st-start': '#d9d9d4', 'st-start-ink': '#0d0d0d', 'st-start-soft': '#ededea', 'st-start-deep': '#2b2b2b',
    'st-ready': '#30a862', 'st-ready-ink': '#0d0d0d', 'st-ready-soft': '#e4f1e9', 'st-ready-deep': '#117542',
    'st-coming': '#0d0d0d', 'st-coming-ink': '#c5ff2e', 'st-coming-soft': '#e9eedf', 'st-coming-deep': '#3f5f00',
    'st-oncall': '#5cb6ff', 'st-oncall-ink': '#0d0d0d', 'st-oncall-soft': '#e2eff9', 'st-oncall-deep': '#0a6aa8',
    'st-happened': '#1f3bd6', 'st-happened-ink': '#ffffff', 'st-happened-soft': '#e8ebfb', 'st-happened-deep': '#1f3bd6',
    'st-break': '#f0b13c', 'st-break-ink': '#0d0d0d', 'st-break-soft': '#fbf0d9', 'st-break-deep': '#8d5b00',
    'st-over': '#c2410c', 'st-over-ink': '#ffffff', 'st-over-soft': '#fbe7dc', 'st-over-deep': '#a33608',
    'st-problem': '#a80d26', 'st-problem-ink': '#ffffff', 'st-problem-soft': '#fbe4e7', 'st-problem-deep': '#c8102e',
    'st-quiet': '#3a3a3a', 'st-quiet-ink': '#ffffff', 'st-quiet-soft': '#ececea', 'st-quiet-deep': '#3a3a3a',
    'st-go': '#1a7f45', 'st-go-ink': '#ffffff', 'st-go-shadow': '#13603a',
    'st-stop': '#c8102e', 'st-stop-ink': '#ffffff', 'st-stop-shadow': '#a80d26',
    'st-break-shadow': '#b8862a',
    'st-recording': '#a80d26',
  },
};
