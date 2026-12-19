import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import 'tokens.dart';

/// Builds the app's [ThemeData] for one palette and theme (`buildTheme(activePalette, …)`).
///
/// Material components pick their colours from the [ColorScheme] derived
/// here, so a stock `FilledButton` or `TextField` already looks like the
/// product; screens only reach for [AppTokens] for the semantic colours
/// Material has no slot for (live, success, warning).
///
/// Material paints `primary` as a FILL (buttons, switches, checkboxes, the date picker's day), so
/// it is [AppTokens.accentFill] with [AppTokens.onAccent]; where Material would draw `primary` as
/// text or a line (a focused field's label and cursor, a selected list tile, today in the date
/// picker) the theme names [AppTokens.accent] instead, as a palette's text blue can be lighter
/// than its fill blue.
///
/// The palette's shape decides the rest: the radius scale ([AppPalette.radius]), and its
/// elevation. A `glow` palette keeps Material's accent-tinted raised surfaces; `soft` and `flat`
/// paint every surface its own colour (`surfaceTint` transparent), and a `flat` palette, with no
/// shadow to lift anything, rules its fields' edges in [AppTokens.borderStrong].
ThemeData buildTheme(AppPalette palette, Brightness brightness) {
  final t = palette.tokens(brightness);
  final flat = palette.elevation == PaletteElevation.flat;
  final r = palette.radius;
  final (rSm, rMd, rLg, rXl) = (r, r * 1.5, r * 2, r * 2.5);
  final scheme = ColorScheme(
    brightness: brightness,
    primary: t.accentFill,
    onPrimary: t.onAccent,
    primaryContainer: t.accentSubtle,
    onPrimaryContainer: t.textPrimary,
    // Material's second voice is the palette's ink, opaque, with the page on it; its container a
    // grey tray with ink. (Live's fill was here before: a 12% lime tint in a dark Newsprint, so a
    // widget that defaulted to it drew a see-through fill.)
    secondary: t.textPrimary,
    onSecondary: t.bgPrimary,
    secondaryContainer: t.bgTertiary,
    onSecondaryContainer: t.textPrimary,
    error: t.dangerDeep,
    onError: t.onDanger,
    errorContainer: t.dangerSubtle,
    onErrorContainer: t.danger,
    surface: t.bgPrimary,
    onSurface: t.textPrimary,
    onSurfaceVariant: t.textSecondary,
    surfaceContainerLowest: t.bgPrimary,
    surfaceContainerLow: t.bgSecondary,
    surfaceContainer: t.bgSecondary,
    surfaceContainerHigh: t.bgTertiary,
    surfaceContainerHighest: t.bgElevated,
    outline: t.borderStrong,
    outlineVariant: t.border,
    // Shadows are neutral black in every palette (the web's shadows are lists, not one colour).
    shadow: const Color(0xFF000000),
    scrim: t.scrim,
    inverseSurface: t.textPrimary,
    onInverseSurface: t.bgPrimary,
    inversePrimary: t.accentHover,
    surfaceTint: palette.elevation == PaletteElevation.glow ? t.accentFill : const Color(0x00000000),
  );

  final text = _textTheme(t);
  final rounded = RoundedRectangleBorder(borderRadius: BorderRadius.circular(rMd));
  final fieldEdge = flat ? t.borderStrong : t.border;
  OutlineInputBorder field(Color color, [double width = 1]) =>
      OutlineInputBorder(borderRadius: BorderRadius.circular(rSm), borderSide: BorderSide(color: color, width: width));
  const minButton = Size(Space.touch, Space.touch);

  return ThemeData(
    useMaterial3: true,
    brightness: brightness,
    colorScheme: scheme,
    scaffoldBackgroundColor: t.bgPrimary,
    canvasColor: t.bgPrimary,
    fontFamily: Fonts.body,
    textTheme: text,
    extensions: [t, palette.states(brightness)],
    splashFactory: InkSparkle.splashFactory,
    materialTapTargetSize: MaterialTapTargetSize.padded,
    visualDensity: VisualDensity.standard,
    appBarTheme: AppBarTheme(
      backgroundColor: t.bgPrimary,
      foregroundColor: t.textPrimary,
      elevation: 0,
      scrolledUnderElevation: 0,
      centerTitle: false,
      titleTextStyle: text.titleLarge,
      systemOverlayStyle: brightness == Brightness.dark
          ? SystemUiOverlayStyle.light.copyWith(statusBarColor: const Color(0x00000000))
          : SystemUiOverlayStyle.dark.copyWith(statusBarColor: const Color(0x00000000)),
    ),
    cardTheme: CardThemeData(
      color: t.bgSecondary,
      elevation: 0,
      margin: EdgeInsets.zero,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(rMd),
        side: BorderSide(color: t.border),
      ),
    ),
    dividerTheme: DividerThemeData(color: t.border, thickness: 1, space: 1),
    filledButtonTheme: FilledButtonThemeData(
      style: FilledButton.styleFrom(
        minimumSize: minButton,
        shape: rounded,
        textStyle: text.labelLarge,
        padding: const EdgeInsets.symmetric(horizontal: Space.lg, vertical: Space.md),
      ),
    ),
    outlinedButtonTheme: OutlinedButtonThemeData(
      style: OutlinedButton.styleFrom(
        minimumSize: minButton,
        shape: rounded,
        foregroundColor: t.textPrimary,
        side: BorderSide(color: t.borderStrong),
        textStyle: text.labelLarge,
        padding: const EdgeInsets.symmetric(horizontal: Space.lg, vertical: Space.md),
      ),
    ),
    textButtonTheme: TextButtonThemeData(
      style: TextButton.styleFrom(minimumSize: minButton, foregroundColor: t.accentHover, textStyle: text.labelLarge),
    ),
    iconButtonTheme: IconButtonThemeData(style: IconButton.styleFrom(minimumSize: minButton)),
    inputDecorationTheme: InputDecorationTheme(
      filled: true,
      fillColor: t.bgSecondary,
      contentPadding: const EdgeInsets.symmetric(horizontal: Space.md, vertical: Space.md),
      labelStyle: TextStyle(color: t.textSecondary),
      floatingLabelStyle: WidgetStateTextStyle.resolveWith(
        (s) => TextStyle(
          color: s.contains(WidgetState.error)
              ? t.danger
              : s.contains(WidgetState.focused)
                  ? t.accent
                  : t.textSecondary,
        ),
      ),
      hintStyle: TextStyle(color: t.textMuted),
      // Material writes a field's error (its `errorText`, the over-limit counter, the error cursor)
      // in `colorScheme.error`, which is the danger FILL ([AppTokens.dangerDeep]): too light a text
      // on a sheet in some palettes. Error words take the danger TEXT colour.
      errorStyle: TextStyle(color: t.danger),
      border: field(fieldEdge),
      enabledBorder: field(fieldEdge),
      disabledBorder: field(t.border),
      focusedBorder: field(t.accent, 1.5),
      errorBorder: field(t.danger),
    ),
    textSelectionTheme: TextSelectionThemeData(
      cursorColor: t.accent,
      selectionColor: t.accent.withValues(alpha: 0.4),
      selectionHandleColor: t.accent,
    ),
    listTileTheme: ListTileThemeData(selectedColor: t.accent),
    datePickerTheme: DatePickerThemeData(
      todayForegroundColor: WidgetStateProperty.resolveWith((s) => s.contains(WidgetState.selected) ? t.onAccent : t.accent),
      todayBorder: BorderSide(color: t.accent),
    ),
    chipTheme: ChipThemeData(
      backgroundColor: t.bgTertiary,
      selectedColor: t.accentSubtle,
      side: BorderSide(color: t.border),
      labelStyle: text.labelMedium,
      shape: const StadiumBorder(),
    ),
    navigationBarTheme: NavigationBarThemeData(
      backgroundColor: t.bgSecondary,
      indicatorColor: t.accentSubtle,
      elevation: 0,
      height: 68,
      labelTextStyle: WidgetStateProperty.resolveWith(
        (s) => text.labelSmall!.copyWith(color: s.contains(WidgetState.selected) ? t.accentHover : t.textMuted),
      ),
      iconTheme: WidgetStateProperty.resolveWith(
        (s) => IconThemeData(color: s.contains(WidgetState.selected) ? t.accentHover : t.textMuted),
      ),
    ),
    bottomSheetTheme: BottomSheetThemeData(
      backgroundColor: t.bgSecondary,
      modalBackgroundColor: t.bgSecondary,
      showDragHandle: true,
      dragHandleColor: t.borderStrong,
      shape: RoundedRectangleBorder(borderRadius: BorderRadius.vertical(top: Radius.circular(rXl))),
    ),
    dialogTheme: DialogThemeData(
      backgroundColor: t.bgSecondary,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(rLg),
        side: flat ? BorderSide(color: t.borderStrong) : BorderSide.none,
      ),
      titleTextStyle: text.titleLarge,
      contentTextStyle: text.bodyMedium,
    ),
    snackBarTheme: SnackBarThemeData(
      behavior: SnackBarBehavior.floating,
      backgroundColor: t.bgElevated,
      contentTextStyle: text.bodyMedium,
      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(rSm)),
    ),
    progressIndicatorTheme: ProgressIndicatorThemeData(color: t.accent, linearTrackColor: t.bgTertiary),
    segmentedButtonTheme: SegmentedButtonThemeData(
      style: SegmentedButton.styleFrom(
        backgroundColor: t.bgSecondary,
        selectedBackgroundColor: t.bgElevated,
        selectedForegroundColor: t.textPrimary,
        foregroundColor: t.textMuted,
        side: BorderSide(color: t.border),
      ),
    ),
  );
}

/// A picker's `builder` (`showTimePicker(builder: errorTextAsDanger)`): Material's time picker
/// writes "Enter a valid time" in `colorScheme.error`, the danger FILL, not through the field
/// theme's `errorStyle`; under this its error words take the danger TEXT colour, as a field's do.
Widget errorTextAsDanger(BuildContext context, Widget? child) {
  final theme = Theme.of(context);
  return Theme(
    data: theme.copyWith(colorScheme: theme.colorScheme.copyWith(error: context.tokens.danger)),
    child: child!,
  );
}

TextTheme _textTheme(AppTokens t) {
  TextStyle display(double size, FontWeight w, {double height = 1.15}) => TextStyle(
        fontFamily: Fonts.display,
        fontSize: size,
        fontWeight: w,
        height: height,
        letterSpacing: -0.2,
        color: t.textPrimary,
      );
  TextStyle body(double size, FontWeight w, Color c, {double height = 1.45}) =>
      TextStyle(fontFamily: Fonts.body, fontSize: size, fontWeight: w, height: height, color: c);

  return TextTheme(
    displayLarge: display(40, FontWeight.w800),
    displayMedium: display(32, FontWeight.w800),
    displaySmall: display(28, FontWeight.w800),
    headlineLarge: display(26, FontWeight.w800),
    headlineMedium: display(22, FontWeight.w800),
    headlineSmall: display(20, FontWeight.w700),
    titleLarge: display(18, FontWeight.w700),
    titleMedium: display(16, FontWeight.w700),
    titleSmall: body(14, FontWeight.w600, t.textPrimary),
    bodyLarge: body(16, FontWeight.w400, t.textPrimary),
    bodyMedium: body(14, FontWeight.w400, t.textPrimary),
    bodySmall: body(12.5, FontWeight.w400, t.textSecondary),
    labelLarge: body(15, FontWeight.w600, t.textPrimary, height: 1.2),
    labelMedium: body(13, FontWeight.w500, t.textSecondary, height: 1.2),
    labelSmall: body(11.5, FontWeight.w500, t.textMuted, height: 1.2),
  );
}

/// Numbers that line up (timers, counts, phone numbers): JetBrains Mono with
/// tabular figures, so a ticking timer never shifts its neighbours.
TextStyle monoStyle(BuildContext context, {double size = 14, FontWeight weight = FontWeight.w500, Color? color}) {
  final t = context.tokens;
  return TextStyle(
    fontFamily: Fonts.mono,
    fontSize: size,
    fontWeight: weight,
    color: color ?? t.textSecondary,
    fontFeatures: const [FontFeature.tabularFigures()],
    height: 1.2,
  );
}
