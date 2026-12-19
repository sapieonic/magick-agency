// The palette generator's rules (tooling/palette-dart.mjs): `node --test tooling/palette-dart.test.mjs`.
// The Mobile workflow runs it beside `node tooling/palette-dart.mjs --check`.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  APP_TOKEN_FIELDS, OVERRIDES, STATE_FIELDS, STATE_TONES, TINT_TEXT_PAIRS, alphaBlend, buildTheme, contrast, cssHex,
  dartColor, loadRegistry, parseColor, renderDart,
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

test('every palette builds in both themes, and the mapping names only tokens the contract has', () => {
  for (const [id, palette] of Object.entries(PALETTES)) {
    for (const mode of ['dark', 'light']) {
      const tokens = new Set(Object.keys(palette[mode]));
      for (const [, src] of APP_TOKEN_FIELDS) assert.ok(tokens.has(src), `${id}.${mode}: ${src}`);
      for (const [, src] of STATE_FIELDS) assert.ok(tokens.has(src), `${id}.${mode}: ${src}`);
      for (const [, stem] of STATE_TONES) assert.ok(tokens.has(`st-${stem}`), `${id}.${mode}: st-${stem}`);
      const { app, state } = buildTheme(palette, mode);
      assert.equal(Object.keys(app).length, APP_TOKEN_FIELDS.length);
      assert.equal(Object.keys(state).length, STATE_TONES.length + STATE_FIELDS.length);
    }
  }
  // Every Dart field has a token of its own: nothing is derived in the script.
  for (const [field, src] of [...APP_TOKEN_FIELDS, ...STATE_FIELDS]) assert.equal(typeof src, 'string', field);
});

test('a value comes from its token unless an override says otherwise, and says so', () => {
  for (const [id, palette] of Object.entries(PALETTES)) {
    for (const mode of ['dark', 'light']) {
      const { app, state } = buildTheme(palette, mode);
      const overridden = OVERRIDES[id]?.[mode] ?? {};
      for (const [field, token] of APP_TOKEN_FIELDS) {
        if (field in overridden) {
          assert.deepEqual([cssHex(app[field].color), app[field].from], [cssHex(parseColor(overridden[field])), 'override']);
        } else {
          assert.deepEqual([cssHex(app[field].color), app[field].from], [cssHex(parseColor(palette[mode][token], palette[mode])), token]);
        }
      }
      for (const [field, token] of STATE_FIELDS) {
        if (!(field in overridden)) assert.equal(state[field].from, token, `${id}.${mode}.${field}`);
      }
    }
  }
  const np = buildTheme(PALETTES.newsprint, 'dark');
  // Newsprint's dark danger is coral text; its fill is a pigment red that carries its own label.
  assert.deepEqual([cssHex(np.app.dangerDeep.color), np.app.dangerDeep.from], ['#d7193a', 'danger-fill']);
  assert.ok(contrast(np.app.onDanger.color, np.app.dangerDeep.color) >= 4.5);
  // The scrim is the palette's (Material's `scrim`); classic keeps the app's old wash by override.
  assert.deepEqual([cssHex(np.app.scrim.color), np.app.scrim.from], ['#00000099', 'scrim']);
  assert.equal(cssHex(buildTheme(PALETTES.classic, 'light').app.scrim.color), '#050508cc');
  // The recording dot is the same in both themes, as the band is.
  assert.equal(cssHex(np.state.recording.color), cssHex(buildTheme(PALETTES.newsprint, 'light').state.recording.color));
});

test('every palette passes on a phone as it stands: status text on its tint needs no deepening', () => {
  for (const palette of Object.values(PALETTES)) {
    for (const mode of ['dark', 'light']) {
      const { app } = buildTheme(palette, mode);
      for (const [text, tint] of TINT_TEXT_PAIRS) {
        for (const ground of [app.bgPrimary.color, app.bgSecondary.color]) {
          assert.ok(contrast(app[text].color, alphaBlend(app[tint].color, ground)) >= 4.5, `${palette.id}.${mode}: ${text} on ${tint}`);
        }
      }
    }
  }
  // Newsprint's light success and warning are the source's own values, not a generator's shade.
  const { app } = buildTheme(PALETTES.newsprint, 'light');
  assert.deepEqual([app.success.from, app.warning.from], ['success', 'warning']);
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

test('a palette whose fill or tint pair fails is refused, naming the pair', () => {
  const broken = (patch) => ({ ...PALETTES.newsprint, id: 'broken', light: { ...PALETTES.newsprint.light, ...patch } });
  assert.throws(() => buildTheme(broken({ 'accent-fill': '#8fa2ff' }), 'light'), /broken\.light: onAccent on accentFill/);
  assert.throws(() => buildTheme(broken({ 'danger-fill': '#ff5a6a' }), 'light'), /broken\.light: onDanger on dangerDeep/);
  assert.throws(() => buildTheme(broken({ 'st-stop-ink': '#c8102e' }), 'light'), /broken\.light: onStop on stop/);
  assert.throws(() => buildTheme(broken({ 'st-happened-ink': '#3352ff' }), 'light'), /broken\.light: happened\.ink on happened\.band/);
  assert.throws(() => buildTheme(broken({ 'st-coming-deep': '#c5ff2e' }), 'light'), /broken\.light: coming\.deep on bgSecondary and coming\.soft/);
  // Newsprint's light success before it was fixed at the source: 4.25:1 on its tint over the page.
  assert.throws(
    () => buildTheme(broken({ success: '#127a45', 'success-subtle': 'rgba(18, 122, 69, 0.1)' }), 'light'),
    /broken\.light: success on successSubtle is 4\.2\d:1/,
  );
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
