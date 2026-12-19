// The palette generator's rules (tooling/palette-dart.mjs): `node --test tooling/palette-dart.test.mjs`.
// The Mobile workflow runs it beside `node tooling/palette-dart.mjs --check`.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  APP_TOKEN_FIELDS, KNOWN_SHORTFALLS, OVERRIDES, ROOT, STATE_FIELDS, STATE_TONES, TINT_TEXT_PAIRS, alphaBlend,
  assertTypeScriptStripping, buildTheme, contrast, cssHex, dartColor, dartConstName, loadRegistry, pairRatios, parseColor,
  renderDart,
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
  assert.ok(TINT_TEXT_PAIRS.some(([text, tint]) => text === 'info' && tint === 'infoSubtle'), 'the Ready to dial rail');
  for (const palette of Object.values(PALETTES)) {
    for (const mode of ['dark', 'light']) {
      const { app } = buildTheme(palette, mode);
      const allowed = KNOWN_SHORTFALLS[palette.id]?.[mode] ?? [];
      for (const [text, tint] of TINT_TEXT_PAIRS) {
        if (allowed.includes(`${text} on ${tint}`)) continue;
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

test('the only known shortfall is classic\'s light info on its tint, and it still falls short', () => {
  // Classic is the app before B29, kept as it was: its light "Ready to dial" rail read 2.94:1. An
  // entry that no longer falls short is stale and goes; a new palette gets none.
  assert.deepEqual(KNOWN_SHORTFALLS, { classic: { light: ['info on infoSubtle'] } });
  for (const [id, modes] of Object.entries(KNOWN_SHORTFALLS)) {
    for (const [mode, pairs] of Object.entries(modes)) {
      for (const what of pairs) {
        const ratios = pairRatios(buildTheme(PALETTES[id], mode), what);
        assert.ok(ratios.some((r) => r < 4.5), `${id}.${mode}: ${what} passes now (${ratios.map((r) => r.toFixed(2))}); drop it`);
      }
    }
  }
  assert.equal(pairRatios(buildTheme(PALETTES.classic, 'light'), 'info on infoSubtle')[0].toFixed(2), '2.94');
  // Another palette with classic's info pair is refused: the exception is classic's alone.
  const { light } = PALETTES.classic;
  const twin = { ...PALETTES.newsprint, id: 'twin', light: { ...PALETTES.newsprint.light, info: light.info, 'info-subtle': light['info-subtle'] } };
  assert.throws(() => buildTheme(twin, 'light'), /twin\.light: info on infoSubtle is 2\.\d\d:1/);
});

test('a label or a solid ground must be opaque; a tint or liveFill is measured over its ground', () => {
  const broken = (mode, patch) => ({ ...PALETTES.newsprint, id: 'broken', [mode]: { ...PALETTES.newsprint[mode], ...patch } });
  const cases = [
    [{ 'accent-fill': 'rgba(31, 59, 214, 0.35)' }, /accentFill \(accent-fill\) is translucent/],
    [{ 'on-accent': 'rgba(255, 255, 255, 0.1)' }, /onAccent \(on-accent\) is translucent/],
    [{ 'danger-fill': 'rgba(200, 16, 46, 0.5)' }, /dangerDeep \(danger-fill\) is translucent/],
    [{ 'on-danger': '#ffffff80' }, /onDanger \(on-danger\) is translucent/],
    [{ 'on-live': 'rgba(197, 255, 46, 0.4)' }, /onLive \(on-live\) is translucent/],
    [{ success: 'rgba(26, 127, 69, 0.9)' }, /success \(success\) is translucent/],
    [{ info: 'rgba(10, 106, 168, 0.9)' }, /info \(info\) is translucent/],
    [{ 'bg-secondary': 'rgba(255, 255, 255, 0.5)' }, /bgSecondary \(bg-secondary\) is translucent/],
    [{ 'st-coming': 'rgba(13, 13, 13, 0.6)' }, /coming\.band \(st-coming\) is translucent/],
    [{ 'st-coming-ink': 'rgba(197, 255, 46, 0.6)' }, /coming\.ink \(st-coming-ink\) is translucent/],
    [{ 'st-quiet-deep': 'rgba(0, 0, 0, 0.7)' }, /quiet\.deep \(st-quiet-deep\) is translucent/],
    [{ 'st-go': 'rgba(26, 127, 69, 0.7)' }, /go \(st-go\) is translucent/],
    [{ 'st-stop-ink': 'rgba(255, 255, 255, 0.7)' }, /onStop \(st-stop-ink\) is translucent/],
  ];
  for (const [patch, message] of cases) {
    assert.throws(() => buildTheme(broken('light', patch), 'light'), message, JSON.stringify(patch));
  }
  assert.throws(() => buildTheme(broken('light', { 'accent-fill': 'rgba(31, 59, 214, 0.35)' }), 'light'), /must be opaque/);
  // Newsprint's dark Call button is a lime wash: liveFill may be translucent, measured over the page and a card.
  assert.notEqual(buildTheme(PALETTES.newsprint, 'dark').app.liveFill.color.a, 255);
  // A translucent state tint is laid over the card before its deep text is measured: a pale wash
  // over a dark card passes where the bare wash, read as opaque, would not.
  const washed = broken('dark', { 'st-quiet-soft': 'rgba(255, 255, 255, 0.04)' });
  const { state } = buildTheme(washed, 'dark');
  assert.ok(contrast(state.quiet.deep.color, parseColor('#ffffff')) < 4.5, 'read as opaque, the wash would fail');
});

test('the generator refuses a Node that cannot strip TypeScript, saying which Node it needs', () => {
  assert.doesNotThrow(() => assertTypeScriptStripping({ typescript: 'strip' }, 'v22.18.0'));
  assert.doesNotThrow(() => assertTypeScriptStripping({ typescript: 'transform' }, 'v23.0.0'));
  for (const features of [{ typescript: false }, {}, null]) {
    assert.throws(() => assertTypeScriptStripping(features, 'v22.12.0'), /Node v22\.12\.0 cannot import the palettes .*Node 22\.18 or later/);
  }
});

/**
 * Classic is the app before B29, value for value: its colours as `lib/app/theme/tokens.dart` held
 * them at 378117f (renamed: ember → live, emberDeep → liveFill, emberSubtle → liveSubtle, onAction
 * → onGo and onStop). The fields added since take the values the old app hard-coded: accentFill
 * its accent (the old app filled with the accent), onLive and onDanger its white, scrim its
 * 0xCC050508 and recording its "Recorded" dot 0xFFFF6B6B.
 */
const OLD_APP = {
  dark: {
    app: {
      bgPrimary: 'FF0C0C11', bgSecondary: 'FF131318', bgTertiary: 'FF1A1A21', bgElevated: 'FF212128',
      textPrimary: 'FFF1F1F5', textSecondary: 'FFB4B4C2', textMuted: 'FF8A8A9C',
      accent: 'FF7656F6', accentHover: 'FF9B82FF', accentSubtle: '1F7C5CFC', accentFill: 'FF7656F6', onAccent: 'FFFFFFFF',
      live: 'FFFA8231', liveSubtle: '21FA8231', liveFill: 'FFC65100', onLive: 'FFFFFFFF',
      success: 'FF3FCF9E', successSubtle: '1F3FCF9E', warning: 'FFE8A63F', warningSubtle: '1FE8A63F',
      danger: 'FFEF6B6B', dangerDeep: 'FFC83C3C', onDanger: 'FFFFFFFF', dangerSubtle: '1FEF6B6B',
      info: 'FF56B8F0', infoSubtle: '1F56B8F0',
      border: '14FFFFFF', borderStrong: '24FFFFFF', borderFocus: '807C5CFC', scrim: 'CC050508',
    },
    state: {
      start: ['FF2D3047', 'FFFFFFFF', 'FF23253A', 'FFC9CBE0'],
      ready: ['FF077461', 'FFFFFFFF', 'FF0E2B26', 'FF3FCF9E'],
      coming: ['FF0A6FAE', 'FFFFFFFF', 'FF0D2636', 'FF56B8F0'],
      onCall: ['FF1D4FB8', 'FFFFFFFF', 'FF131F3D', 'FF8FB0FF'],
      happened: ['FF6A4DE4', 'FFFFFFFF', 'FF1F1A3A', 'FFB9A8FF'],
      onBreak: ['FFF0B548', 'FF2E1D00', 'FF32270F', 'FFE8A63F'],
      over: ['FFC2410C', 'FFFFFFFF', 'FF36190C', 'FFFF9A6B'],
      problem: ['FFBE3440', 'FFFFFFFF', 'FF371418', 'FFEF6B6B'],
      quiet: ['FF4A5165', 'FFFFFFFF', 'FF1F2128', 'FFB4B4C2'],
      go: 'FF077461', goEdge: 'FF05574A', stop: 'FFBE3440', stopEdge: 'FF942631',
      onGo: 'FFFFFFFF', onStop: 'FFFFFFFF', recording: 'FFFF6B6B',
    },
  },
  light: {
    app: {
      bgPrimary: 'FFF5F6F8', bgSecondary: 'FFFFFFFF', bgTertiary: 'FFEBECF0', bgElevated: 'FFFAFAFC',
      textPrimary: 'FF17172B', textSecondary: 'FF4A5165', textMuted: 'FF697084',
      accent: 'FF6A4DE4', accentHover: 'FF5A40CE', accentSubtle: '1A6A4DE4', accentFill: 'FF6A4DE4', onAccent: 'FFFFFFFF',
      live: 'FFAD4804', liveSubtle: '1ABD4F05', liveFill: 'FFA33F04', onLive: 'FFFFFFFF',
      success: 'FF077461', successSubtle: '1A0F9B80', warning: 'FF8C5F0E', warningSubtle: '1AB8801C',
      danger: 'FFBE3440', dangerDeep: 'FFBE3440', onDanger: 'FFFFFFFF', dangerSubtle: '17D03F4B',
      info: 'FF0B8FD4', infoSubtle: '1A0B8FD4',
      border: '29545E7E', borderStrong: '3D545E7E', borderFocus: '5C6A4DE4', scrim: 'CC050508',
    },
    state: {
      start: ['FF2D3047', 'FFFFFFFF', 'FFECEEF4', 'FF2D3047'],
      ready: ['FF077461', 'FFFFFFFF', 'FFE1F4EF', 'FF06614F'],
      coming: ['FF0A6FAE', 'FFFFFFFF', 'FFE2F1FB', 'FF085C91'],
      onCall: ['FF1D4FB8', 'FFFFFFFF', 'FFE6EDFB', 'FF1A45A0'],
      happened: ['FF6A4DE4', 'FFFFFFFF', 'FFEFEBFD', 'FF5A40CE'],
      onBreak: ['FFF0B548', 'FF2E1D00', 'FFFDF3DC', 'FF7A4F06'],
      over: ['FFC2410C', 'FFFFFFFF', 'FFFDE9DF', 'FFA33608'],
      problem: ['FFBE3440', 'FFFFFFFF', 'FFFBE6E8', 'FFA82A36'],
      quiet: ['FF4A5165', 'FFFFFFFF', 'FFECEEF2', 'FF3D4356'],
      go: 'FF077461', goEdge: 'FF05574A', stop: 'FFBE3440', stopEdge: 'FF942631',
      onGo: 'FFFFFFFF', onStop: 'FFFFFFFF', recording: 'FFFF6B6B',
    },
  },
};

test('classic generates the app before B29, value for value', () => {
  const dart = (hex) => `Color(0x${hex})`;
  for (const mode of ['dark', 'light']) {
    const { app, state } = buildTheme(PALETTES.classic, mode);
    const want = OLD_APP[mode];
    assert.deepEqual(Object.keys(want.app), APP_TOKEN_FIELDS.map(([f]) => f), `${mode}: every AppTokens field is pinned`);
    for (const [field, hex] of Object.entries(want.app)) {
      assert.equal(dartColor(app[field].color), dart(hex), `classic.${mode}.${field}`);
    }
    assert.deepEqual(
      Object.keys(want.state),
      [...STATE_TONES.map(([f]) => f), ...STATE_FIELDS.map(([f]) => f)],
      `${mode}: every StateTokens field is pinned`,
    );
    for (const [field, hex] of Object.entries(want.state)) {
      if (Array.isArray(hex)) {
        const got = ['band', 'ink', 'soft', 'deep'].map((p) => dartColor(state[field][p].color));
        assert.deepEqual(got, hex.map(dart), `classic.${mode}.${field}`);
      } else {
        assert.equal(dartColor(state[field].color), dart(hex), `classic.${mode}.${field}`);
      }
    }
  }
});

/**
 * Hand-kept native copies of the default palette's light colours (AS14: the app opens light):
 * what the phone paints before Flutter's first frame, and the lock-screen ring, which is native.
 * A palette change that forgets them fails here.
 */
test('the native screens carry the default palette\'s light colours', () => {
  const light = PALETTES[DEFAULT_PALETTE_ID].light;
  const hex = (token) => cssHex(parseColor(light[token], light)).slice(1);
  const mobile = (rel) => readFileSync(join(ROOT, 'apps/mobile', rel), 'utf8');

  // Android's launch screen: bg-primary.
  for (const rel of ['drawable/launch_background.xml', 'drawable-v21/launch_background.xml']) {
    const xml = mobile(`android/app/src/main/res/${rel}`);
    const colours = [...xml.matchAll(/android:color="#([0-9a-fA-F]{6})"/g)].map((m) => m[1].toLowerCase());
    assert.deepEqual(colours, [hex('bg-primary')], rel);
  }

  // iOS's launch screen: bg-primary as sRGB components.
  const storyboard = mobile('ios/Runner/Base.lproj/LaunchScreen.storyboard');
  const m = /<color key="backgroundColor" red="([\d.]+)" green="([\d.]+)" blue="([\d.]+)" alpha="1" colorSpace="custom" customColorSpace="sRGB"\/>/.exec(storyboard);
  assert.ok(m, 'LaunchScreen.storyboard has an sRGB background colour');
  const bg = parseColor(light['bg-primary'], light);
  assert.deepEqual(m.slice(1, 4).map((c) => Math.round(Number(c) * 255)), [bg.r, bg.g, bg.b], 'LaunchScreen.storyboard');

  // Android's lock-screen ring: the Call coming band and its ink, Answer on go, Decline on stop.
  const kt = mobile('android/app/src/main/kotlin/com/magickagency/agent/ring/RingCopy.kt');
  const ring = Object.fromEntries([...kt.matchAll(/const val (\w+) = 0x([0-9A-Fa-f]{6})\b/g)].map((x) => [x[1], x[2].toLowerCase()]));
  assert.deepEqual(ring, {
    BACKGROUND: hex('st-coming'),
    TITLE: hex('st-coming-ink'),
    TEXT: hex('st-go-ink'),
    ANSWER: hex('st-go'),
    DECLINE: hex('st-stop'),
  });
  assert.equal(hex('st-stop-ink'), hex('st-go-ink'), 'one TEXT colour serves both buttons');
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
    assert.match(dart, new RegExp(`'${id}': ${dartConstName(id)},`));
    assert.match(dart, new RegExp(`paletteId == '${id}' \\? ${dartConstName(id)}`));
  }
  assert.match(dart, new RegExp(`const defaultPaletteId = '${DEFAULT_PALETTE_ID}';`));
  assert.match(dart, /_unknownPaletteId as AppPalette;/);
  assert.equal(renderDart({ PALETTES, DEFAULT_PALETTE_ID }), dart, 'deterministic');
});

test('a hyphenated id becomes a camel-cased Dart constant', () => {
  assert.equal(dartConstName('newsprint'), 'newsprintPalette');
  assert.equal(dartConstName('harbour-night'), 'harbourNightPalette');
  assert.equal(dartConstName('high_contrast'), 'highContrastPalette');
  const harbour = { ...PALETTES.newsprint, id: 'harbour-night', name: 'Harbour night' };
  const dart = renderDart({ PALETTES: { ...PALETTES, 'harbour-night': harbour }, DEFAULT_PALETTE_ID });
  assert.match(dart, /const harbourNightPalette = AppPalette\(/);
  assert.match(dart, /'harbour-night': harbourNightPalette,/);
  assert.match(dart, /paletteId == 'harbour-night' \? harbourNightPalette/);
});
