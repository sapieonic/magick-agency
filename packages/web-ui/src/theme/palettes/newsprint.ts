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
  shape: { radius: 4, elevation: 'flat' },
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
    'danger': '#ff5a6a',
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
    /* AS1's station states, unchanged from classic: a ruled system read from across a calling
       floor. (`st-happened` is still the old violet; whether Newsprint retunes it is open.) */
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
    'st-recording': '#ff8f8f',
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
    'danger': '#c8102e',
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
