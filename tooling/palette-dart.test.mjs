// The palette generator's rules (tooling/palette-dart.mjs): `node --test tooling/palette-dart.test.mjs`.
// The Mobile workflow runs it beside `node tooling/palette-dart.mjs --check`.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  APP_TOKEN_FIELDS, DERIVED, OVERRIDES, STATE_FIELDS, STATE_TONES, alphaBlend, buildTheme, contrast, cssHex,
  dartColor, loadRegistry, parseColor, renderDart, separate,
} from './palette-dart.mjs';

const { PALETTES, DEFAULT_PALETTE_ID } = await loadRegistry();

test('parses every colour form a palette writes, and refuses what is not one colour', () => {
  assert.equal(dartColor(parseColor('#3352ff')), 'Color(0xFF3352FF)');
  assert.equal(dartColor(parseColor('#fff')), 'Color(0xFFFFFFFF)');
  // Alpha rounds as the hand-written Dart did: 0.12 → 0x1F, 0.5 → 0x80, 0.13 → 0x21.
  assert.equal(dartColor(parseColor('rgba(124, 92, 252, 0.12)')), 'Color(0x1F7C5CFC)');
  assert.equal(dartColor(parseColor('rgba(124, 92, 252, 0.5)')), 'Color(0x807C5CFC)');
  assert.equal(dartColor(parseColor('rgba(250, 130, 49, 0.13)')), 'Color(0x21FA8231)');
  assert.equal(dartColor(parseColor('rgb(1, 2, 3)')), 'Color(0xFF010203)');
  assert.equal(dartColor(parseColor('linear-gradient(#3352ff, #3352ff)')), 'Color(0xFF3352FF)');
  assert.equal(dartColor(parseColor('var(--a)', { a: 'var(--b)', b: '#000000' })), 'Color(0xFF000000)');
  assert.throws(() => parseColor('linear-gradient(135deg, #7c5cfc, #b982ff)'), /not one colour/);
  assert.throws(() => parseColor('none'), /not one colour/);
  assert.throws(() => parseColor('var(--nope)', {}), /names no token/);
  assert.throws(() => parseColor('var(--a)', { a: 'var(--a)' }), /refers to itself/);
});

test('contrast and blending match WCAG and Flutter', () => {
  assert.equal(contrast(parseColor('#000'), parseColor('#fff')).toFixed(2), '21.00');
  assert.equal(contrast(parseColor('#777'), parseColor('#777')), 1);
  assert.equal(cssHex(alphaBlend(parseColor('rgba(0, 0, 0, 0.5)'), parseColor('#ffffff'))), '#7f7f7f');
});

test('separate: a passing colour is kept; a failing one moves away from the ground until it passes', () => {
  const white = parseColor('#ffffff');
  const dark = parseColor('#0d0d0d');
  const ok = parseColor('#1f3bd6');
  assert.equal(separate(ok, [white], 4.5), ok);
  const light = parseColor('#ff5a6a');
  const deeper = separate(light, [white], 4.5);
  assert.ok(contrast(deeper, white) >= 4.5);
  assert.ok(deeper.r <= light.r && deeper.g <= light.g && deeper.b <= light.b, 'darker on a light ground');
  assert.ok(contrast(separate(parseColor('#3352ff'), [dark], 4.5), dark) >= 4.5);
  const lifted = separate(parseColor('#3352ff'), [dark], 4.5);
  assert.ok(lifted.r >= 0x33 && lifted.g >= 0x52, 'lighter on a dark ground');
});

test('every palette builds in both themes, and the mapping names only tokens the contract has', () => {
  for (const [id, palette] of Object.entries(PALETTES)) {
    for (const mode of ['dark', 'light']) {
      const tokens = new Set(Object.keys(palette[mode]));
      for (const [, src] of APP_TOKEN_FIELDS) if (typeof src === 'string') assert.ok(tokens.has(src), `${id}.${mode}: ${src}`);
      for (const [, src] of STATE_FIELDS) if (typeof src === 'string') assert.ok(tokens.has(src), `${id}.${mode}: ${src}`);
      for (const [, stem] of STATE_TONES) assert.ok(tokens.has(`st-${stem}`), `${id}.${mode}: st-${stem}`);
      const { app, state } = buildTheme(palette, mode);
      assert.equal(Object.keys(app).length, APP_TOKEN_FIELDS.length);
      assert.equal(Object.keys(state).length, STATE_TONES.length + STATE_FIELDS.length);
    }
  }
  for (const [, src] of [...APP_TOKEN_FIELDS, ...STATE_FIELDS]) if (typeof src !== 'string') assert.ok(DERIVED[src.derive], src.derive);
});

test('a value comes from the source unless a rule or an override says otherwise, and says so', () => {
  const np = buildTheme(PALETTES.newsprint, 'dark');
  assert.deepEqual([cssHex(np.app.accent.color), np.app.accent.from], ['#8fa2ff', 'accent']);
  assert.deepEqual([cssHex(np.app.accentFill.color), np.app.accentFill.from], ['#3352ff', 'accent-fill']);
  // Newsprint's dark danger is too light for white: the derived fill is deeper and passes.
  assert.match(np.app.dangerDeep.from, /^derived/);
  assert.ok(contrast(np.app.onAccent.color, np.app.dangerDeep.color) >= 4.5);
  assert.ok(contrast(np.app.onAccent.color, parseColor(PALETTES.newsprint.dark.danger)) < 4.5);
  // The recording dot is the same in both themes.
  assert.equal(cssHex(np.state.recording.color), cssHex(buildTheme(PALETTES.newsprint, 'light').state.recording.color));
});

test('the AA rule deepens a status text colour that falls short on its tint, and leaves the tint', () => {
  const light = PALETTES.newsprint.light;
  const { app } = buildTheme(PALETTES.newsprint, 'light');
  for (const [text, tint] of [['warning', 'warning-subtle'], ['success', 'success-subtle']]) {
    const page = alphaBlend(parseColor(light[tint]), parseColor(light['bg-primary']));
    if (contrast(parseColor(light[text]), page) < 4.5) {
      assert.match(app[text].from, /AA:/, text);
      assert.ok(contrast(app[text].color, page) >= 4.5, text);
    }
  }
  assert.equal(cssHex(app.warningSubtle.color), cssHex(parseColor(light['warning-subtle'])));
});

test('overrides name real fields, and only classic has any', () => {
  assert.deepEqual(Object.keys(OVERRIDES), ['classic']);
  const bad = { classic: { dark: { nope: '#000' } } };
  const saved = OVERRIDES.classic;
  OVERRIDES.classic = bad.classic;
  try {
    assert.throws(() => buildTheme(PALETTES.classic, 'dark'), /names no Dart field/);
  } finally {
    OVERRIDES.classic = saved;
  }
});

test('a palette whose fill fails is refused, naming the pair', () => {
  const broken = {
    ...PALETTES.newsprint,
    id: 'broken',
    dark: { ...PALETTES.newsprint.dark, 'accent-fill': '#8fa2ff' },
  };
  assert.throws(() => buildTheme(broken, 'dark'), /broken\.dark: onAccent on accentFill/);
});

test('the Dart source registers every palette, the default, and picks the active one as a constant', () => {
  const dart = renderDart({ PALETTES, DEFAULT_PALETTE_ID });
  assert.match(dart, /^\/\/ GENERATED — do not edit; source packages\/web-ui\/src\/theme\/palettes/);
  for (const id of Object.keys(PALETTES)) {
    assert.match(dart, new RegExp(`'${id}': ${id}Palette,`));
    assert.match(dart, new RegExp(`paletteId == '${id}' \\? ${id}Palette`));
  }
  assert.match(dart, new RegExp(`const defaultPaletteId = '${DEFAULT_PALETTE_ID}';`));
  assert.match(dart, /_unknownPaletteId as AppPalette;/);
  assert.equal(renderDart({ PALETTES, DEFAULT_PALETTE_ID }), dart, 'deterministic');
});
