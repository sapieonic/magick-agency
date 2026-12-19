#!/usr/bin/env node
/**
 * Generates the agent app's colours from the web palettes (B29, docs/theming.md §7).
 *
 * The palettes in `packages/web-ui/src/theme/palettes/` are the one source of every colour the
 * product paints. The mobile app is Dart and cannot import them, so this script loads the registry
 * (plain data: Node strips the types) and writes `apps/mobile/lib/app/theme/palettes.g.dart`: for
 * every palette a const `AppPalette` with its `AppTokens` and `StateTokens` for dark and light,
 * its base radius and elevation, then the registry, the default id and the palette this build
 * paints with.
 *
 *   node tooling/palette-dart.mjs           write the Dart file
 *   node tooling/palette-dart.mjs --check   exit 1 when the committed file is stale
 *
 * Both run `dart format` (Flutter's `bin` on PATH) over the output, from `apps/mobile`, so the
 * file is formatted exactly as the pinned SDK formats it. The Mobile workflow runs `--check`, and
 * `node --test tooling/palette-dart.test.mjs` for the rules below.
 *
 * ── What it does to a value ─────────────────────────────────────────────────
 * 1. MAP: each Dart field names the web token it is (APP_TOKEN_FIELDS, STATE_FIELDS). A web
 *    token no Dart field names is not emitted (gradients, glows, shadows, chart series, …).
 *    A value is `#rgb`, `#rrggbb`, `rgb()`/`rgba()`, a solid `linear-gradient(c, c)` or
 *    `var(--token)`; anything else on a mapped token fails the run with the token's name.
 * 2. DERIVE: Dart fields with no web token come from a documented rule on the palette's own
 *    values (DERIVED), never from a literal.
 * 3. AA ON THE PHONE (TINT_TEXT_RULE): the app draws each status colour, and live, as text on its
 *    own `-subtle` tint (call bands, banners, pills). Where that pair is under 4.5:1 over the page
 *    or a card, the TEXT colour is moved away from the ground (towards black on a light ground,
 *    white on a dark one) in 1% steps until it passes; the tint keeps the source value.
 * 4. OVERRIDE (OVERRIDES): a short per-palette list of exact values. Only classic has one: the
 *    app's colours before B29, value for value, so rolling back is still one word.
 * 5. VERIFY: every pair the app fills is checked at 4.5:1; a failure stops the run and names the
 *    pair, so the palette is fixed at the source (the app's own test checks them again).
 *
 * Every emitted line carries where its value came from (`// bg-primary`, `// derived: …`,
 * `// AA: …`, `// override`), so the generated file can be audited without this script.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const SOURCE_DIR = join(ROOT, 'packages/web-ui/src/theme/palettes');
const MOBILE = join(ROOT, 'apps/mobile');
const OUT_REL = 'lib/app/theme/palettes.g.dart';
export const OUT_PATH = join(MOBILE, OUT_REL);

// ── The mapping ───────────────────────────────────────────────────────────

/**
 * `AppTokens` field ← web token, in the Dart class's field order. A string is the token; an
 * object `{ derive }` names a rule in DERIVED. Web tokens not listed are not emitted.
 */
export const APP_TOKEN_FIELDS = [
  ['bgPrimary', 'bg-primary'],
  ['bgSecondary', 'bg-secondary'],
  ['bgTertiary', 'bg-tertiary'],
  ['bgElevated', 'bg-elevated'],
  ['textPrimary', 'text-primary'],
  ['textSecondary', 'text-secondary'],
  ['textMuted', 'text-muted'],
  ['accent', 'accent'],
  ['accentHover', 'accent-hover'],
  ['accentSubtle', 'accent-subtle'],
  ['accentFill', 'accent-fill'],
  ['onAccent', 'on-accent'],
  ['live', 'live'],
  ['liveSubtle', 'live-subtle'],
  ['liveFill', 'live-fill'],
  ['onLive', 'on-live'],
  ['success', 'success'],
  ['successSubtle', 'success-subtle'],
  ['warning', 'warning'],
  ['warningSubtle', 'warning-subtle'],
  ['danger', 'danger'],
  ['dangerDeep', { derive: 'dangerFill' }],
  ['dangerSubtle', 'danger-subtle'],
  ['info', 'info'],
  ['infoSubtle', 'info-subtle'],
  ['border', 'border'],
  ['borderStrong', 'border-strong'],
  ['borderFocus', 'border-focus'],
];

/** `StateTokens`' `StateColors` fields, Dart name ← the web's `st-<name>` stem. */
export const STATE_TONES = [
  ['start', 'start'],
  ['ready', 'ready'],
  ['coming', 'coming'],
  ['onCall', 'oncall'],
  ['happened', 'happened'],
  ['onBreak', 'break'],
  ['over', 'over'],
  ['problem', 'problem'],
  ['quiet', 'quiet'],
];

/** `StateColors` field ← the suffix after `st-<stem>`. */
const STATE_PARTS = [
  ['band', ''],
  ['ink', '-ink'],
  ['soft', '-soft'],
  ['deep', '-deep'],
];

/** `StateTokens`' single colours, after the tones. */
export const STATE_FIELDS = [
  ['go', 'st-go'],
  ['goEdge', 'st-go-shadow'],
  ['stop', 'st-stop'],
  ['stopEdge', 'st-stop-shadow'],
  ['onAction', { derive: 'onAction' }],
  ['recording', { derive: 'recording' }],
];

/**
 * Dart fields with no web token of their own. Each rule reads only the palette's values.
 * `t` is the theme's resolved web tokens, `other` the other theme's.
 */
export const DERIVED = {
  /**
   * The danger FILL, behind `on-accent` (filled destructive buttons). The web fills danger only
   * on hover, so it has no such token: `danger` itself when `on-accent` reads 4.5:1 on it, else
   * `danger` moved away from `on-accent` (darker under white) in 1% steps until it does.
   */
  dangerFill: {
    doc: 'danger, deepened until on-accent reads 4.5:1 on it',
    value: (t) => separate(t.danger, [t['on-accent']], 4.5),
  },
  /**
   * Text on the go and stop buttons: the ready band's ink (go is the ready colour). The web
   * writes `#fff` there.
   */
  onAction: { doc: 'st-ready-ink', value: (t) => t['st-ready-ink'] },
  /**
   * The "Recorded" dot on the call band. A band is the same in both themes, so the dot is too:
   * the dark theme's `st-problem-deep`, a light red that stands out on the deep bands.
   */
  recording: { doc: "the dark theme's st-problem-deep", value: (t, mode, other) => (mode === 'dark' ? t : other)['st-problem-deep'] },
};

/**
 * The status colours (and live) the app draws as text on their own tint: [text, tint] fields.
 * Each must read 4.5:1 on the tint laid over the page and over a card.
 */
export const TINT_TEXT_PAIRS = [
  ['success', 'successSubtle'],
  ['warning', 'warningSubtle'],
  ['danger', 'dangerSubtle'],
  ['live', 'liveSubtle'],
];

/**
 * Exact values for one palette and theme, applied after the rules. Only classic: the app's own
 * values before B29 (some deeper than the web's, for AA on a phone), kept so classic is the old
 * app exactly. A new palette gets no entry: fix its source instead.
 */
export const OVERRIDES = {
  classic: {
    dark: {
      accent: '#7656f6',
      accentFill: '#7656f6',
      liveFill: '#c65100',
      onLive: '#ffffff',
      dangerDeep: '#c83c3c',
      recording: '#ff6b6b',
    },
    light: {
      live: '#ad4804',
      liveFill: '#a33f04',
      onLive: '#ffffff',
      success: '#077461',
      warning: '#8c5f0e',
      danger: '#be3440',
      dangerDeep: '#be3440',
      recording: '#ff6b6b',
    },
  },
};

// ── Colour ────────────────────────────────────────────────────────────────

/** A colour as 8-bit channels; `a` is 0..255, as Dart's `Color(0xAARRGGBB)` holds it. */
const rgba = (r, g, b, a = 255) => ({ r, g, b, a });

const clamp8 = (n) => Math.max(0, Math.min(255, Math.round(n)));

/**
 * Parses one solid colour, resolving `var(--x)` against `tokens` and a solid gradient to its
 * colour. Throws on anything that is not one colour.
 */
export function parseColor(value, tokens = {}, seen = []) {
  const v = String(value).trim();
  let m;
  if ((m = /^#([0-9a-f]{3})$/i.exec(v))) {
    const [r, g, b] = [...m[1]].map((c) => parseInt(c + c, 16));
    return rgba(r, g, b);
  }
  if ((m = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(v))) {
    const n = parseInt(m[1], 16);
    return rgba((n >> 16) & 255, (n >> 8) & 255, n & 255, m[2] ? parseInt(m[2], 16) : 255);
  }
  if ((m = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*(?:,\s*([\d.]+)\s*)?\)$/i.exec(v))) {
    const a = m[4] === undefined ? 1 : Number(m[4]);
    return rgba(clamp8(Number(m[1])), clamp8(Number(m[2])), clamp8(Number(m[3])), clamp8(a * 255));
  }
  if ((m = /^var\(--([a-z0-9-]+)\)$/.exec(v))) {
    if (seen.includes(m[1])) throw new Error(`var(--${m[1]}) refers to itself`);
    if (!(m[1] in tokens)) throw new Error(`var(--${m[1]}) names no token`);
    return parseColor(tokens[m[1]], tokens, [...seen, m[1]]);
  }
  if ((m = /^linear-gradient\((.*)\)$/.exec(v))) {
    const stops = m[1].split(/,(?![^(]*\))/).map((s) => s.trim());
    const colors = stops.map((s) => parseColor(s, tokens, seen));
    if (colors.every((c) => sameColor(c, colors[0]))) return colors[0];
  }
  throw new Error(`"${v}" is not one colour`);
}

const sameColor = (x, y) => x.r === y.r && x.g === y.g && x.b === y.b && x.a === y.a;

const hex2 = (n) => clamp8(n).toString(16).padStart(2, '0').toUpperCase();

/** `Color(0xAARRGGBB)`. */
export const dartColor = (c) => `Color(0x${hex2(c.a)}${hex2(c.r)}${hex2(c.g)}${hex2(c.b)})`;

/** `#rrggbb` (`#rrggbbaa` when translucent), for comments and messages. */
export const cssHex = (c) => `#${hex2(c.r)}${hex2(c.g)}${hex2(c.b)}${c.a === 255 ? '' : hex2(c.a)}`.toLowerCase();

/**
 * Flutter's `Color.alphaBlend`: `fg` over `bg`. Like Flutter's, the channels are not rounded (a
 * blend is only ever measured, never emitted), so the ratios here are the app test's.
 */
export function alphaBlend(fg, bg) {
  const a = fg.a / 255;
  if (a === 0) return bg;
  if (a === 1) return fg;
  const ba = bg.a / 255;
  const outA = a + ba * (1 - a);
  const ch = (f, b) => (f * a + b * ba * (1 - a)) / outA;
  return rgba(ch(fg.r, bg.r), ch(fg.g, bg.g), ch(fg.b, bg.b), outA * 255);
}

/** Flutter's `Color.computeLuminance` (alpha ignored). */
export function luminance(c) {
  const lin = (v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
}

/** WCAG contrast ratio of two opaque colours. */
export function contrast(x, y) {
  const [hi, lo] = [luminance(x), luminance(y)].sort((p, q) => q - p);
  return (hi + 0.05) / (lo + 0.05);
}

/** `c` mixed `k` (0..1) of the way towards `to`, alpha kept. */
const mix = (c, to, k) => rgba(clamp8(c.r + (to.r - c.r) * k), clamp8(c.g + (to.g - c.g) * k), clamp8(c.b + (to.b - c.b) * k), c.a);

const BLACK = rgba(0, 0, 0);
const WHITE = rgba(255, 255, 255);

/**
 * `c` itself when it reads `min`:1 against every one of `grounds` (opaque), else `c` moved away
 * from them in 1% steps (towards black when the first ground is light, towards white when it is
 * dark) to the first step that reads `min` against all of them. Throws if no step does.
 */
export function separate(c, grounds, min) {
  const passes = (x) => grounds.every((g) => contrast(x, g) >= min);
  if (passes(c)) return c;
  const to = luminance(grounds[0]) > 0.18 ? BLACK : WHITE;
  for (let k = 1; k <= 100; k++) {
    const x = mix(c, to, k / 100);
    if (passes(x)) return x;
  }
  throw new Error(`no step of ${cssHex(c)} reads ${min}:1 on ${grounds.map(cssHex).join(', ')}`);
}

// ── Building one palette ──────────────────────────────────────────────────

/**
 * One theme's Dart values: `{ app: { field: { color, from } }, state: { … } }`, where `from` says
 * where the value came from (for the emitted comment).
 */
export function buildTheme(palette, mode) {
  const web = palette[mode];
  const other = palette[mode === 'dark' ? 'light' : 'dark'];
  const resolve = (token) => {
    if (!(token in web)) throw new Error(`${palette.id}.${mode}: no token "${token}"`);
    try {
      return parseColor(web[token], web);
    } catch (e) {
      throw new Error(`${palette.id}.${mode}.${token}: ${e.message}`);
    }
  };
  const resolvedWeb = new Proxy({}, { get: (_, k) => resolve(String(k)) });
  const resolvedOther = new Proxy({}, {
    get: (_, k) => parseColor(other[String(k)], other),
  });
  const pick = (src) =>
    typeof src === 'string'
      ? { color: resolve(src), from: src }
      : { color: DERIVED[src.derive].value(resolvedWeb, mode, resolvedOther), from: `derived: ${DERIVED[src.derive].doc}` };

  const app = Object.fromEntries(APP_TOKEN_FIELDS.map(([field, src]) => [field, pick(src)]));
  const state = {};
  for (const [field, stem] of STATE_TONES) {
    state[field] = Object.fromEntries(STATE_PARTS.map(([part, suffix]) => [part, pick(`st-${stem}${suffix}`)]));
  }
  for (const [field, src] of STATE_FIELDS) state[field] = pick(src);

  // AA on the phone: status text on its own tint, over the page and over a card.
  for (const [text, tint] of TINT_TEXT_PAIRS) {
    const grounds = [app.bgPrimary.color, app.bgSecondary.color].map((g) => alphaBlend(app[tint].color, g));
    const was = app[text].color;
    const now = separate(was, grounds, 4.5);
    if (!sameColor(was, now)) app[text] = { color: now, from: `${app[text].from}; AA: ${cssHex(was)} deepened for 4.5:1 on ${tint}` };
  }

  const overrides = OVERRIDES[palette.id]?.[mode] ?? {};
  for (const [field, value] of Object.entries(overrides)) {
    const color = parseColor(value);
    if (field in app) app[field] = { color, from: 'override' };
    else if (field in state && !('band' in state[field])) state[field] = { color, from: 'override' };
    else throw new Error(`OVERRIDES.${palette.id}.${mode}.${field} names no Dart field`);
  }

  verify(palette.id, mode, app, state);
  return { app, state };
}

/** The pairs the app fills, at 4.5:1; throws naming the first that fails. */
function verify(id, mode, app, state) {
  const c = (f) => app[f].color;
  const pairs = [
    ['onAccent on accentFill', c('onAccent'), [c('accentFill')]],
    ['onAccent on dangerDeep', c('onAccent'), [c('dangerDeep')]],
    ['onLive on liveFill', c('onLive'), [c('bgPrimary'), c('bgSecondary')].map((g) => alphaBlend(c('liveFill'), g))],
    ['onAction on go', state.onAction.color, [state.go.color]],
    ['onAction on stop', state.onAction.color, [state.stop.color]],
    ...TINT_TEXT_PAIRS.map(([text, tint]) => [
      `${text} on ${tint}`, c(text), [c('bgPrimary'), c('bgSecondary')].map((g) => alphaBlend(c(tint), g)),
    ]),
  ];
  for (const [what, fg, grounds] of pairs) {
    for (const g of grounds) {
      const r = contrast(fg, g);
      if (r < 4.5) throw new Error(`${id}.${mode}: ${what} is ${r.toFixed(2)}:1 (${cssHex(fg)} on ${cssHex(g)}); fix the palette`);
    }
  }
}

// ── Emitting Dart ─────────────────────────────────────────────────────────

const dartString = (s) => `'${String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\$/g, '\\$')}'`;

const ELEVATIONS = { flat: 'flat', soft: 'soft', glow: 'glow' };

/**
 * One `field: Color(…),` line with where its value came from: a token name or `override` trails
 * the line; a rule's longer note goes on the line above, so `dart format` keeps the value on one.
 */
const field = (name, { color, from }) =>
  /^[a-z0-9-]+$/.test(from) ? `${name}: ${dartColor(color)}, // ${from}` : `// ${from}\n${name}: ${dartColor(color)},`;

function emitAppTokens({ app }) {
  return `AppTokens(\n${APP_TOKEN_FIELDS.map(([f]) => field(f, app[f])).join('\n')}\n)`;
}

function emitStateTokens({ state }) {
  const tones = STATE_TONES.map(([f, stem]) => {
    const parts = STATE_PARTS.map(([p]) => `${p}: ${dartColor(state[f][p].color)},`).join(' ');
    return `${f}: StateColors(${parts}), // st-${stem}`;
  });
  const singles = STATE_FIELDS.map(([f]) => field(f, state[f]));
  return `StateTokens(\n${[...tones, ...singles].join('\n')}\n)`;
}

/** The Dart source, before `dart format`. */
export function renderDart(registry) {
  const { PALETTES, DEFAULT_PALETTE_ID } = registry;
  const ids = Object.keys(PALETTES);
  const constName = (id) => `${id.replace(/[-_](\w)/g, (_, c) => c.toUpperCase())}Palette`;
  const blocks = ids.map((id) => {
    const p = PALETTES[id];
    if (p.id !== id) throw new Error(`PALETTES.${id} has id "${p.id}"`);
    if (!(p.shape.elevation in ELEVATIONS)) throw new Error(`${id}: unknown elevation "${p.shape.elevation}"`);
    const dark = buildTheme(p, 'dark');
    const light = buildTheme(p, 'light');
    return [
      `/// ${p.name}: ${p.description}`,
      `const ${constName(id)} = AppPalette(`,
      `id: ${dartString(id)},`,
      `name: ${dartString(p.name)},`,
      `radius: ${Number(p.shape.radius)},`,
      `elevation: PaletteElevation.${ELEVATIONS[p.shape.elevation]},`,
      `dark: ${emitAppTokens(dark)},`,
      `light: ${emitAppTokens(light)},`,
      `darkStates: ${emitStateTokens(dark)},`,
      `lightStates: ${emitStateTokens(light)},`,
      `);`,
    ].join('\n');
  });
  // The active palette as a constant expression (a map lookup is not one), so `Radii` stays
  // const. An id no palette has falls to a cast that cannot succeed: the build fails.
  const chain = (pick) => `${ids.map((id) => `paletteId == ${dartString(id)} ? ${pick(id)} : `).join('')}_unknownPaletteId as`;
  return `// GENERATED — do not edit; source packages/web-ui/src/theme/palettes
// Regenerate from the repository root: node tooling/palette-dart.mjs
// The mapping, the derived fields and the AA rule are documented there (docs/theming.md §7).

import 'dart:ui' show Color;

import 'palette.dart';
import 'tokens.dart';

${blocks.join('\n\n')}

/// Every palette, by id, in the source registry's order.
const palettes = <String, AppPalette>{
${ids.map((id) => `${dartString(id)}: ${constName(id)},`).join('\n')}
};

/// The source's \`DEFAULT_PALETTE_ID\`: the palette a build paints with unless \`PALETTE\` names another.
const defaultPaletteId = ${dartString(DEFAULT_PALETTE_ID)};

const Object _unknownPaletteId = paletteId;

/// The palette this build paints with: \`palettes[paletteId]\` as a constant. An unknown
/// \`PALETTE\` fails the build here (a constant cast of the id).
const AppPalette activePalette = ${chain(constName)} AppPalette;

/// [activePalette]'s base radius, as a constant for [Radii].
const double activeRadius = ${chain((id) => Number(PALETTES[id].shape.radius))} double;
`;
}

/** Formats Dart source with the SDK on PATH, as if it were the generated file in the app. */
export function dartFormat(source) {
  try {
    return execFileSync('dart', ['format', `--stdin-name=${OUT_REL}`], {
      cwd: MOBILE,
      input: source,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (e) {
    const why = e.code === 'ENOENT' ? 'dart is not on PATH (put Flutter\'s bin on PATH)' : String(e.stderr || e.message);
    throw new Error(`dart format failed: ${why}`);
  }
}

export async function loadRegistry() {
  return import(pathToFileURL(join(SOURCE_DIR, 'index.ts')).href);
}

async function main(argv) {
  const want = dartFormat(renderDart(await loadRegistry()));
  const rel = relative(ROOT, OUT_PATH);
  if (argv.includes('--check')) {
    let have = '';
    try {
      have = readFileSync(OUT_PATH, 'utf8');
    } catch {
      // a missing file is stale
    }
    if (have !== want) {
      console.error(`${rel} is stale. Run: node tooling/palette-dart.mjs`);
      process.exit(1);
    }
    console.log(`${rel} is up to date.`);
    return;
  }
  writeFileSync(OUT_PATH, want);
  console.log(`wrote ${rel}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
