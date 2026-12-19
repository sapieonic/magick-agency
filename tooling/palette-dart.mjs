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
 * 1. MAP: each Dart field names the web token it is (APP_TOKEN_FIELDS, STATE_FIELDS). Every Dart
 *    field has a token of its own: nothing is derived or written here. A web token no Dart field
 *    names is not emitted (gradients, glows, shadows, chart series, …). A value is `#rgb`,
 *    `#rrggbb`, `rgb()`/`rgba()`, a solid `linear-gradient(c, c)` or `var(--token)`; anything
 *    else on a mapped token fails the run with the token's name.
 * 2. OVERRIDE (OVERRIDES): a short per-palette list of exact values. Only classic has one: the
 *    app's colours before B29, value for value, so rolling back is still one word.
 * 3. VERIFY: every pair the app draws text with is checked at 4.5:1 (each label on its fill, each
 *    status colour, info and live on its own tint over the page and a card, each station state's
 *    ink on its band and its deep colour on a card and on its tint over the card); a failure stops
 *    the run and names the pair, so the palette is fixed at the source (the web's contrast test
 *    checks the same pairs, and the app's own test checks them again). Every token drawn as a
 *    label or a solid ground must be opaque (OPAQUE): a translucent one would pass the ratio (which
 *    ignores alpha) and read as something else on the phone. Only tints, the scrim and
 *    `liveFill` may be translucent, and those are measured laid over their ground.
 *    KNOWN_SHORTFALLS lists the pairs a palette is allowed to miss: only classic's, the old app's
 *    look, kept as it was.
 *
 * Every emitted line carries where its value came from (`// bg-primary`, `// override`), so the
 * generated file can be audited without this script.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const SOURCE_DIR = join(ROOT, 'packages/web-ui/src/theme/palettes');
const MOBILE = join(ROOT, 'apps/mobile');
const OUT_REL = 'lib/app/theme/palettes.g.dart';
export const OUT_PATH = join(MOBILE, OUT_REL);

/**
 * The palettes are TypeScript, imported as they are: Node must strip the types itself, which it
 * does by default from 22.18 (`process.features.typescript` is `'strip'` or `'transform'`). An
 * older Node fails with a cryptic "Unknown file extension .ts"; this says what to do instead.
 */
export function assertTypeScriptStripping(features = process.features, version = process.version) {
  if (features?.typescript) return;
  throw new Error(
    `Node ${version} cannot import the palettes (packages/web-ui/src/theme/palettes/*.ts): it does not strip ` +
      'TypeScript types. Use Node 22.18 or later (.nvmrc), or run with --experimental-strip-types.',
  );
}

// ── The mapping ───────────────────────────────────────────────────────────

/** `AppTokens` field ← web token, in the Dart class's field order. Web tokens not listed are not emitted. */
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
  ['dangerDeep', 'danger-fill'],
  ['onDanger', 'on-danger'],
  ['dangerSubtle', 'danger-subtle'],
  ['info', 'info'],
  ['infoSubtle', 'info-subtle'],
  ['border', 'border'],
  ['borderStrong', 'border-strong'],
  ['borderFocus', 'border-focus'],
  ['scrim', 'scrim'],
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
  ['onGo', 'st-go-ink'],
  ['onStop', 'st-stop-ink'],
  ['recording', 'st-recording'],
];

/**
 * The status colours (and live) the app draws as text on their own tint: [text, tint] fields.
 * Each must read 4.5:1 on the tint laid over the page and over a card (VERIFY).
 */
export const TINT_TEXT_PAIRS = [
  ['success', 'successSubtle'],
  ['warning', 'warningSubtle'],
  ['danger', 'dangerSubtle'],
  ['info', 'infoSubtle'],
  ['live', 'liveSubtle'],
];

/**
 * The pairs a palette may miss, by palette and theme, each named as VERIFY names it. Only
 * classic, which must stay the app before B29 value for value: its light `info` on its tint
 * (the soft phone's "Ready to dial" rail) was 2.94:1 then and is kept, a known shortfall, not a
 * pass. A new palette gets no entry: fix its source instead. The app's contrast test
 * (`station_contrast_test.dart`) holds the same list.
 */
export const KNOWN_SHORTFALLS = {
  classic: { light: ['info on infoSubtle'] },
};

/**
 * The fields drawn as a label or a solid ground: each must be opaque. A contrast ratio ignores
 * alpha (as Flutter's `computeLuminance` does), so a translucent label or fill would pass here and
 * read as something else on the phone. The tints (`*Subtle`, a state's `soft`), the scrim, the
 * borders and `liveFill` (Newsprint's dark Call button is a lime wash) may be translucent; VERIFY
 * measures each tint, and `liveFill`, laid over its ground.
 */
export const OPAQUE_APP_FIELDS = [
  'bgPrimary', 'bgSecondary', 'bgTertiary', 'bgElevated',
  'textPrimary', 'textSecondary', 'textMuted',
  'accent', 'accentHover', 'accentFill', 'onAccent',
  'live', 'onLive',
  'success', 'warning', 'danger', 'dangerDeep', 'onDanger', 'info',
];
/** The station's: every state's band, ink and deep colour; go and stop with their labels. */
export const OPAQUE_STATE_PARTS = ['band', 'ink', 'deep'];
export const OPAQUE_STATE_FIELDS = ['go', 'stop', 'onGo', 'onStop'];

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
      onDanger: '#ffffff',
      recording: '#ff6b6b',
      scrim: '#050508cc',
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
      scrim: '#050508cc',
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

// ── Building one palette ──────────────────────────────────────────────────

/**
 * One theme's Dart values: `{ app: { field: { color, from } }, state: { … } }`, where `from` says
 * where the value came from (for the emitted comment).
 */
export function buildTheme(palette, mode) {
  const web = palette[mode];
  const resolve = (token) => {
    if (!(token in web)) throw new Error(`${palette.id}.${mode}: no token "${token}"`);
    try {
      return parseColor(web[token], web);
    } catch (e) {
      throw new Error(`${palette.id}.${mode}.${token}: ${e.message}`);
    }
  };
  const pick = (src) => ({ color: resolve(src), from: src });

  const app = Object.fromEntries(APP_TOKEN_FIELDS.map(([field, src]) => [field, pick(src)]));
  const state = {};
  for (const [field, stem] of STATE_TONES) {
    state[field] = Object.fromEntries(STATE_PARTS.map(([part, suffix]) => [part, pick(`st-${stem}${suffix}`)]));
  }
  for (const [field, src] of STATE_FIELDS) state[field] = pick(src);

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

/**
 * The pairs the app fills, at 4.5:1, and the opacity of what it draws them with; throws naming the
 * first that fails.
 */
function verify(id, mode, app, state) {
  const c = (f) => app[f].color;
  const opaque = [
    ...OPAQUE_APP_FIELDS.map((f) => [f, app[f]]),
    ...STATE_TONES.flatMap(([f]) => OPAQUE_STATE_PARTS.map((p) => [`${f}.${p}`, state[f][p]])),
    ...OPAQUE_STATE_FIELDS.map((f) => [f, state[f]]),
  ];
  for (const [what, { color, from }] of opaque) {
    if (color.a !== 255) {
      throw new Error(`${id}.${mode}: ${what} (${from}) is translucent (${cssHex(color)}); a label or a solid ground must be opaque`);
    }
  }
  const overPageAndCard = (f) => [c('bgPrimary'), c('bgSecondary')].map((g) => alphaBlend(c(f), g));
  const pairs = [
    ['onAccent on accentFill', c('onAccent'), [c('accentFill')]],
    ['onDanger on dangerDeep', c('onDanger'), [c('dangerDeep')]],
    ['onLive on liveFill', c('onLive'), overPageAndCard('liveFill')],
    ['onGo on go', state.onGo.color, [state.go.color]],
    ['onStop on stop', state.onStop.color, [state.stop.color]],
    ...TINT_TEXT_PAIRS.map(([text, tint]) => [`${text} on ${tint}`, c(text), overPageAndCard(tint)]),
    // The station's states (AS1): the band's ink on the band, the deep colour on a card and on
    // its own tint (laid over the card, should a palette make it translucent).
    ...STATE_TONES.flatMap(([f]) => [
      [`${f}.ink on ${f}.band`, state[f].ink.color, [state[f].band.color]],
      [`${f}.deep on bgSecondary and ${f}.soft`, state[f].deep.color, [c('bgSecondary'), alphaBlend(state[f].soft.color, c('bgSecondary'))]],
    ]),
  ];
  const allowed = KNOWN_SHORTFALLS[id]?.[mode] ?? [];
  for (const [what, fg, grounds] of pairs) {
    if (allowed.includes(what)) continue;
    for (const g of grounds) {
      const r = contrast(fg, g);
      if (r < 4.5) throw new Error(`${id}.${mode}: ${what} is ${r.toFixed(2)}:1 (${cssHex(fg)} on ${cssHex(g)}); fix the palette`);
    }
  }
}

/** The ratios of one pair VERIFY names, on each of its grounds (for the tests). */
export function pairRatios(theme, what) {
  const c = (f) => theme.app[f].color;
  const m = /^(\w+) on (\w+)$/.exec(what);
  if (!m || !(m[1] in theme.app) || !(m[2] in theme.app)) throw new Error(`"${what}" names no app pair`);
  return [c('bgPrimary'), c('bgSecondary')].map((g) => contrast(c(m[1]), alphaBlend(c(m[2]), g)));
}

// ── Emitting Dart ─────────────────────────────────────────────────────────

const dartString = (s) => `'${String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\$/g, '\\$')}'`;

const ELEVATIONS = { flat: 'flat', soft: 'soft', glow: 'glow' };

/** One `field: Color(…),` line, with where its value came from (a token name or `override`). */
const field = (name, { color, from }) => `${name}: ${dartColor(color)}, // ${from}`;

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

/** A palette's Dart constant: its id camel-cased, then `Palette` (`harbour-night` → `harbourNightPalette`). */
export const dartConstName = (id) => `${id.replace(/[-_](\w)/g, (_, c) => c.toUpperCase())}Palette`;

/** The Dart source, before `dart format`. */
export function renderDart(registry) {
  const { PALETTES, DEFAULT_PALETTE_ID } = registry;
  const ids = Object.keys(PALETTES);
  const constName = dartConstName;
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
// The mapping, the overrides and the contrast check are documented there (docs/theming.md §7).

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
  assertTypeScriptStripping();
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
