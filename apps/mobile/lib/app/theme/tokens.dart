import 'package:flutter/material.dart';

import 'palette.dart';

export 'palette.dart';

/// The product's colour tokens for one theme: the web palette's (`packages/web-ui/src/theme`),
/// generated, so the app and the web consoles read as one product (B29, `docs/theming.md` §7).
///
/// Fields only: every instance is a palette's, generated into `palettes.g.dart` by
/// `tooling/palette-dart.mjs` (which documents each field's source token). Read the current
/// theme's with `context.tokens` (see [AppTokensContext]). Screens never use a literal colour: a
/// literal reads in one theme and one palette only.
///
/// The rule the web console set for the two brand hues holds here too: [accent] is what the
/// product is CALLED (identity, navigation, the primary action), [live] is what the platform is
/// DOING (ringing, the available pulse, reconnecting). Live always moves; [warning] never does.
/// Under reduced motion a live indicator keeps a static ring, so "in flight" and "needs
/// attention" stay distinguishable without animation.
///
/// Text and fill are separate colours: [accent] is the accent as text or a line, [accentFill]
/// the filled control with [onAccent] on it; [live] is a dot or text, [liveFill] a filled live
/// surface with [onLive] on it. A palette may make each pair one colour or two (Newsprint's dark
/// accent text is lighter than its fill), so a fill never takes the text colour.
///
/// Contrast (WCAG AA, 4.5:1 for text): each status colour ([success], [warning], [danger],
/// [info]) and [live] is read as text on its own tint (the call bands, the queued break, the
/// banners, the soft phone's rail), and each label on its fill, every one of them opaque; the
/// palette source meets every such pair (the generator refuses one that does not), but for one
/// known shortfall kept on purpose: classic, the app before B29, reads its light [info] on its tint
/// at 2.94:1, as it did. [danger] is tuned as text, so filled destructive buttons use [dangerDeep]
/// with [onDanger] on it, and error words (a field's `errorText`) take [danger]. The app's contrast
/// test checks every palette in both themes.
@immutable
class AppTokens extends ThemeExtension<AppTokens> {
  const AppTokens({
    required this.bgPrimary,
    required this.bgSecondary,
    required this.bgTertiary,
    required this.bgElevated,
    required this.textPrimary,
    required this.textSecondary,
    required this.textMuted,
    required this.accent,
    required this.accentHover,
    required this.accentSubtle,
    required this.accentFill,
    required this.onAccent,
    required this.live,
    required this.liveSubtle,
    required this.liveFill,
    required this.onLive,
    required this.success,
    required this.successSubtle,
    required this.warning,
    required this.warningSubtle,
    required this.danger,
    required this.dangerDeep,
    required this.onDanger,
    required this.dangerSubtle,
    required this.info,
    required this.infoSubtle,
    required this.border,
    required this.borderStrong,
    required this.borderFocus,
    required this.scrim,
  });

  final Color bgPrimary;
  final Color bgSecondary;
  final Color bgTertiary;
  final Color bgElevated;
  final Color textPrimary;
  final Color textSecondary;
  final Color textMuted;

  /// The accent as text or a line: links, the active tab, focus.
  final Color accent;
  final Color accentHover;
  final Color accentSubtle;

  /// A filled accent control (the primary button, the avatar); [onAccent] on it.
  final Color accentFill;

  /// Text and icons on [accentFill].
  final Color onAccent;

  /// What is live, as a dot, line or text on the page.
  final Color live;
  final Color liveSubtle;

  /// A filled live surface (the soft phone's Call button); [onLive] on it. May be translucent.
  final Color liveFill;
  final Color onLive;
  final Color success;
  final Color successSubtle;
  final Color warning;
  final Color warningSubtle;
  final Color danger;

  /// The danger FILL (the web's `danger-fill`), with [onDanger] on it: [danger] is tuned as text
  /// on the background and can be too light a ground for a label.
  final Color dangerDeep;

  /// Text and icons on [dangerDeep] (the web's `on-danger`).
  final Color onDanger;
  final Color dangerSubtle;
  final Color info;
  final Color infoSubtle;
  final Color border;
  final Color borderStrong;
  final Color borderFocus;

  /// The translucent wash over the page behind a dialog or a sheet (Material's `scrim`).
  final Color scrim;

  @override
  AppTokens copyWith() => this;

  @override
  AppTokens lerp(covariant AppTokens? other, double t) {
    if (other == null) return this;
    Color c(Color a, Color b) => Color.lerp(a, b, t)!;
    return AppTokens(
      bgPrimary: c(bgPrimary, other.bgPrimary),
      bgSecondary: c(bgSecondary, other.bgSecondary),
      bgTertiary: c(bgTertiary, other.bgTertiary),
      bgElevated: c(bgElevated, other.bgElevated),
      textPrimary: c(textPrimary, other.textPrimary),
      textSecondary: c(textSecondary, other.textSecondary),
      textMuted: c(textMuted, other.textMuted),
      accent: c(accent, other.accent),
      accentHover: c(accentHover, other.accentHover),
      accentSubtle: c(accentSubtle, other.accentSubtle),
      accentFill: c(accentFill, other.accentFill),
      onAccent: c(onAccent, other.onAccent),
      live: c(live, other.live),
      liveSubtle: c(liveSubtle, other.liveSubtle),
      liveFill: c(liveFill, other.liveFill),
      onLive: c(onLive, other.onLive),
      success: c(success, other.success),
      successSubtle: c(successSubtle, other.successSubtle),
      warning: c(warning, other.warning),
      warningSubtle: c(warningSubtle, other.warningSubtle),
      danger: c(danger, other.danger),
      dangerDeep: c(dangerDeep, other.dangerDeep),
      onDanger: c(onDanger, other.onDanger),
      dangerSubtle: c(dangerSubtle, other.dangerSubtle),
      info: c(info, other.info),
      infoSubtle: c(infoSubtle, other.infoSubtle),
      border: c(border, other.border),
      borderStrong: c(borderStrong, other.borderStrong),
      borderFocus: c(borderFocus, other.borderFocus),
      scrim: c(scrim, other.scrim),
    );
  }
}

/// The agent station's states (the redesign's AS1, `docs/agent-station/design-spec.md` §1): one
/// state, one screen, one colour. The same colour means the same thing on the console and here.
///
/// The colours are the palette's (`st-<state>`, generated): each palette says what colour a state
/// is, the band and its ink one value in both themes. The words below are Newsprint's (the
/// default, 2026-12-19); classic keeps the colours from before it, in brackets.
enum StationTone {
  /// Start of day, Finish work: a paper-grey band with ink (classic: ink slate).
  start,

  /// Ready: green with ink (classic: green with white).
  ready,

  /// Call coming: ink with lime, the palette's live (classic: blue).
  coming,

  /// On call: sky blue with ink, as Live floor's "On a call" (classic: deep blue).
  onCall,

  /// What happened?: the Klein blue, as Live floor's "Choosing outcome" (classic: brand purple).
  happened,

  /// On break, and the app's own pause: amber, dark text.
  onBreak,

  /// Break over time, time over: red-orange.
  over,

  /// Internet problem, call problem, microphone blocked: red (Newsprint's is darker than over).
  problem,

  /// No calls right now, open on another device: graphite (classic: slate).
  quiet,
}

/// One state's four colours (the palette's `st-<state>`, `-ink`, `-soft`, `-deep`).
@immutable
class StateColors {
  const StateColors({required this.band, required this.ink, required this.soft, required this.deep});

  /// The full-width band's fill.
  final Color band;

  /// Text and icons on [band].
  final Color ink;

  /// A pale tint for tiles and chips.
  final Color soft;

  /// The state's colour as text on the page (AA on [AppTokens.bgSecondary] and on [soft]).
  final Color deep;

  @override
  bool operator ==(Object other) =>
      other is StateColors && other.band == band && other.ink == ink && other.soft == soft && other.deep == deep;
  @override
  int get hashCode => Object.hash(band, ink, soft, deep);
}

/// The station's state colours: the palette's `st-*` tokens (the web's station group, AS1),
/// generated into `palettes.g.dart` like [AppTokens]. The bands keep their fills in dark; only
/// the tints and the text-on-page colours change. [go] is "go forward" (Start work, Save & next
/// call), [stop] is "stop" (End call, Finish work), each with the darker edge drawn under the
/// button.
///
/// Read with `context.stateTokens`.
@immutable
class StateTokens extends ThemeExtension<StateTokens> {
  const StateTokens({
    required this.start,
    required this.ready,
    required this.coming,
    required this.onCall,
    required this.happened,
    required this.onBreak,
    required this.over,
    required this.problem,
    required this.quiet,
    required this.go,
    required this.goEdge,
    required this.stop,
    required this.stopEdge,
    required this.onGo,
    required this.onStop,
    required this.recording,
  });

  final StateColors start;
  final StateColors ready;
  final StateColors coming;
  final StateColors onCall;
  final StateColors happened;
  final StateColors onBreak;
  final StateColors over;
  final StateColors problem;
  final StateColors quiet;
  final Color go;
  final Color goEdge;
  final Color stop;
  final Color stopEdge;

  /// Text and icons on [go] (the web's `st-go-ink`).
  final Color onGo;

  /// Text and icons on [stop] (the web's `st-stop-ink`).
  final Color onStop;

  /// The "Recorded" dot on the call band (the same in both themes, as the band is).
  final Color recording;

  StateColors of(StationTone tone) => switch (tone) {
        StationTone.start => start,
        StationTone.ready => ready,
        StationTone.coming => coming,
        StationTone.onCall => onCall,
        StationTone.happened => happened,
        StationTone.onBreak => onBreak,
        StationTone.over => over,
        StationTone.problem => problem,
        StationTone.quiet => quiet,
      };

  @override
  StateTokens copyWith() => this;

  /// Theme changes snap: a band is one state's colour or the other's, never a blend.
  @override
  StateTokens lerp(covariant StateTokens? other, double t) => other == null || t < 0.5 ? this : other;
}

/// Spacing, in logical pixels.
abstract final class Space {
  static const double xs = 4;
  static const double sm = 8;
  static const double md = 12;
  static const double lg = 16;
  static const double xl = 24;
  static const double xxl = 32;

  /// The minimum touch target (Material and Apple HIG agree on ~48/44).
  static const double touch = 48;
}

/// Corner radii, from the active palette's base radius ([activeRadius]): the web's `--radius`,
/// `-lg`, `-xl`, `-2xl` (×1, ×1.5, ×2, ×2.5). Classic is 8 / 12 / 16 / 20, Newsprint 4 / 6 / 8 / 10.
/// [pill] stays round in every palette.
abstract final class Radii {
  static const double sm = activeRadius;
  static const double md = activeRadius * 1.5;
  static const double lg = activeRadius * 2;
  static const double xl = activeRadius * 2.5;
  static const double pill = 999;
}

/// Font families bundled in `assets/fonts`.
abstract final class Fonts {
  static const display = 'PlusJakartaSans';
  static const body = 'Inter';
  static const mono = 'JetBrainsMono';
}

extension AppTokensContext on BuildContext {
  /// The current theme's tokens. Always present: both [ThemeData]s carry them.
  AppTokens get tokens => Theme.of(this).extension<AppTokens>()!;

  /// The station's state colours ([StateTokens]). Always present: both [ThemeData]s carry them.
  StateTokens get stateTokens => Theme.of(this).extension<StateTokens>()!;
}
