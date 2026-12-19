import 'dart:ui' show Brightness;

import 'package:flutter/foundation.dart' show immutable;

import 'tokens.dart';

export 'palettes.g.dart';

/// Which palette this build paints with (B29, `docs/theming.md` §7): the one place to change it.
///
/// `flutter run --dart-define=PALETTE=classic` (or `"PALETTE": "classic"` in an `env/*.json`) picks
/// another; with none it is the web's `DEFAULT_PALETTE_ID` ([defaultPaletteId]). It is a build-time
/// constant, so [Radii] stay const; an id no palette has fails the build ([activePalette]).
const String paletteId = String.fromEnvironment('PALETTE', defaultValue: defaultPaletteId);

/// How a palette lifts the accent off the page (the web's `shape.elevation`). The app draws no
/// accent glow in any palette; `glow` keeps Material's accent-tinted surfaces, `flat` and `soft`
/// paint surfaces their own colour, and `flat` rules its edges instead ([buildTheme]).
enum PaletteElevation { flat, soft, glow }

/// One palette: the colours of both themes, the station's states, and its shape.
///
/// Every instance is generated into `palettes.g.dart` from `packages/web-ui/src/theme/palettes`
/// by `tooling/palette-dart.mjs`; nothing in the app writes a palette by hand.
@immutable
class AppPalette {
  const AppPalette({
    required this.id,
    required this.name,
    required this.radius,
    required this.elevation,
    required this.dark,
    required this.light,
    required this.darkStates,
    required this.lightStates,
  });

  final String id;
  final String name;

  /// The base corner radius ([Radii.sm]); the scale is ×1, ×1.5, ×2, ×2.5, as on the web.
  final double radius;
  final PaletteElevation elevation;
  final AppTokens dark;
  final AppTokens light;
  final StateTokens darkStates;
  final StateTokens lightStates;

  AppTokens tokens(Brightness brightness) => brightness == Brightness.dark ? dark : light;
  StateTokens states(Brightness brightness) => brightness == Brightness.dark ? darkStates : lightStates;
}
