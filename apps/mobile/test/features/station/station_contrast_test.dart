import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:magick_agency_agent/app/theme/tokens.dart';

/// WCAG AA for the colour pairs the app draws text with, in EVERY palette (`palettes`, generated
/// from the web's registry) and both themes: a state colour on its own tint (the call bands, the
/// queued break, the banners, the action error, the soft phone's rail), and the label on each
/// filled control, each drawn in an opaque colour. Body-size
/// text, so 4.5:1 throughout. A palette that fails here is fixed at its source
/// (`packages/web-ui/src/theme/palettes`), then regenerated (`docs/theming.md` §7).
void main() {
  double ratio(Color a, Color b) {
    final la = a.computeLuminance();
    final lb = b.computeLuminance();
    final hi = la > lb ? la : lb;
    final lo = la > lb ? lb : la;
    return (hi + 0.05) / (lo + 0.05);
  }

  test('the registry holds the palette this build paints with, and the default', () {
    expect(palettes, contains(paletteId));
    expect(palettes, contains(defaultPaletteId));
    expect(palettes[paletteId], same(activePalette));
    for (final MapEntry(:key, :value) in palettes.entries) {
      expect(value.id, key);
    }
  });

  test('the radius scale is the active palette\'s (×1, ×1.5, ×2, ×2.5)', () {
    expect([Radii.sm, Radii.md, Radii.lg, Radii.xl], [for (final k in [1, 1.5, 2, 2.5]) activePalette.radius * k]);
  });

  /// The pairs a palette may miss, as the generator's `KNOWN_SHORTFALLS` lists them: only classic,
  /// which stays the app before B29 value for value. Its light info on its tint (the soft phone's
  /// "Ready to dial" rail) was 2.94:1 then and is kept as it was: a known shortfall, not a pass. A
  /// new palette gets no entry; fix its source instead.
  const knownShortfalls = {
    ('classic', Brightness.light): {'info'},
  };

  test('the known shortfalls are classic\'s alone, and still fall short', () {
    expect(knownShortfalls.keys.map((k) => k.$1).toSet(), {'classic'});
    final t = palettes['classic']!.tokens(Brightness.light);
    expect(ratio(t.info, Color.alphaBlend(t.infoSubtle, t.bgPrimary)), lessThan(4.5), reason: 'stale: drop it');
  });

  for (final palette in palettes.values) {
    for (final brightness in Brightness.values) {
      final t = palette.tokens(brightness);
      final s = palette.states(brightness);
      final allowed = knownShortfalls[(palette.id, brightness)] ?? const <String>{};
      group('${palette.id}, ${brightness.name} theme', () {
        // A ratio ignores alpha (computeLuminance does), so what is drawn as a label or a solid
        // ground must be opaque; the tints, the scrim and liveFill may not be, and are measured
        // laid over their ground.
        test('every label and solid ground is opaque', () {
          final opaque = {
            'bgPrimary': t.bgPrimary, 'bgSecondary': t.bgSecondary, 'bgTertiary': t.bgTertiary, 'bgElevated': t.bgElevated,
            'textPrimary': t.textPrimary, 'textSecondary': t.textSecondary, 'textMuted': t.textMuted,
            'accent': t.accent, 'accentHover': t.accentHover, 'accentFill': t.accentFill, 'onAccent': t.onAccent,
            'live': t.live, 'onLive': t.onLive,
            'success': t.success, 'warning': t.warning, 'danger': t.danger, 'dangerDeep': t.dangerDeep,
            'onDanger': t.onDanger, 'info': t.info,
            for (final tone in StationTone.values) ...{
              '${tone.name}.band': s.of(tone).band,
              '${tone.name}.ink': s.of(tone).ink,
              '${tone.name}.deep': s.of(tone).deep,
            },
            'go': s.go, 'stop': s.stop, 'onGo': s.onGo, 'onStop': s.onStop,
          };
          for (final MapEntry(:key, :value) in opaque.entries) {
            expect(value.a, 1.0, reason: '$key is translucent');
          }
        });

        // A tint is translucent: what the eye sees is it over the page or a card.
        for (final base in [('page', t.bgPrimary), ('card', t.bgSecondary)]) {
          for (final (state, fg, tint) in [
            ('warning', t.warning, t.warningSubtle),
            ('success', t.success, t.successSubtle),
            ('danger', t.danger, t.dangerSubtle),
            ('info', t.info, t.infoSubtle),
            ('live', t.live, t.liveSubtle),
          ]) {
            if (allowed.contains(state)) continue;
            test('$state text on its tint over the ${base.$1} is at least 4.5:1', () {
              final ground = Color.alphaBlend(tint, base.$2);
              expect(ratio(fg, ground), greaterThanOrEqualTo(4.5), reason: '$state on ${base.$1}');
            });
          }
          test('onLive on liveFill over the ${base.$1} is at least 4.5:1', () {
            expect(ratio(t.onLive, Color.alphaBlend(t.liveFill, base.$2)), greaterThanOrEqualTo(4.5));
          });
        }

        test('onAccent on accentFill is at least 4.5:1', () {
          expect(ratio(t.onAccent, t.accentFill), greaterThanOrEqualTo(4.5));
        });
        test('onDanger on dangerDeep is at least 4.5:1', () {
          expect(ratio(t.onDanger, t.dangerDeep), greaterThanOrEqualTo(4.5));
        });

        // The redesign's state colours (AS1, design-spec §6.7): the band's ink on its fill, the
        // state's deep colour as text on the card and on its own tint, and the go / stop buttons'
        // text.
        for (final tone in StationTone.values) {
          final c = s.of(tone);
          test('${tone.name}: band ink on the band is at least 4.5:1', () {
            expect(ratio(c.ink, c.band), greaterThanOrEqualTo(4.5));
          });
          test('${tone.name}: deep text on the card and on its tint is at least 4.5:1', () {
            expect(ratio(c.deep, t.bgSecondary), greaterThanOrEqualTo(4.5), reason: 'on the card');
            expect(ratio(c.deep, Color.alphaBlend(c.soft, t.bgSecondary)), greaterThanOrEqualTo(4.5), reason: 'on its tint');
          });
        }
        for (final (fill, ink, color) in [('go', s.onGo, s.go), ('stop', s.onStop, s.stop)]) {
          test('button text on $fill is at least 4.5:1', () {
            expect(ratio(ink, color), greaterThanOrEqualTo(4.5));
          });
        }
      });
    }
  }
}
