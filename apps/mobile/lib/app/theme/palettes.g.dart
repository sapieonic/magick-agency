// GENERATED — do not edit; source packages/web-ui/src/theme/palettes
// Regenerate from the repository root: node tooling/palette-dart.mjs
// The mapping, the overrides and the contrast check are documented there (docs/theming.md §7).

import 'dart:ui' show Color;

import 'palette.dart';
import 'tokens.dart';

/// Classic: Violet accent with a soft glow and an orange live hue on a near-black ground.
const classicPalette = AppPalette(
  id: 'classic',
  name: 'Classic',
  radius: 8,
  elevation: PaletteElevation.glow,
  dark: AppTokens(
    bgPrimary: Color(0xFF0C0C11), // bg-primary
    bgSecondary: Color(0xFF131318), // bg-secondary
    bgTertiary: Color(0xFF1A1A21), // bg-tertiary
    bgElevated: Color(0xFF212128), // bg-elevated
    textPrimary: Color(0xFFF1F1F5), // text-primary
    textSecondary: Color(0xFFB4B4C2), // text-secondary
    textMuted: Color(0xFF8A8A9C), // text-muted
    accent: Color(0xFF7656F6), // override
    accentHover: Color(0xFF9B82FF), // accent-hover
    accentSubtle: Color(0x1F7C5CFC), // accent-subtle
    accentFill: Color(0xFF7656F6), // override
    onAccent: Color(0xFFFFFFFF), // on-accent
    live: Color(0xFFFA8231), // live
    liveSubtle: Color(0x21FA8231), // live-subtle
    liveFill: Color(0xFFC65100), // override
    onLive: Color(0xFFFFFFFF), // override
    success: Color(0xFF3FCF9E), // success
    successSubtle: Color(0x1F3FCF9E), // success-subtle
    warning: Color(0xFFE8A63F), // warning
    warningSubtle: Color(0x1FE8A63F), // warning-subtle
    danger: Color(0xFFEF6B6B), // danger
    dangerDeep: Color(0xFFC83C3C), // override
    onDanger: Color(0xFFFFFFFF), // override
    dangerSubtle: Color(0x1FEF6B6B), // danger-subtle
    info: Color(0xFF56B8F0), // info
    infoSubtle: Color(0x1F56B8F0), // info-subtle
    border: Color(0x14FFFFFF), // border
    borderStrong: Color(0x24FFFFFF), // border-strong
    borderFocus: Color(0x807C5CFC), // border-focus
    scrim: Color(0xCC050508), // override
  ),
  light: AppTokens(
    bgPrimary: Color(0xFFF5F6F8), // bg-primary
    bgSecondary: Color(0xFFFFFFFF), // bg-secondary
    bgTertiary: Color(0xFFEBECF0), // bg-tertiary
    bgElevated: Color(0xFFFAFAFC), // bg-elevated
    textPrimary: Color(0xFF17172B), // text-primary
    textSecondary: Color(0xFF4A5165), // text-secondary
    textMuted: Color(0xFF697084), // text-muted
    accent: Color(0xFF6A4DE4), // accent
    accentHover: Color(0xFF5A40CE), // accent-hover
    accentSubtle: Color(0x1A6A4DE4), // accent-subtle
    accentFill: Color(0xFF6A4DE4), // accent-fill
    onAccent: Color(0xFFFFFFFF), // on-accent
    live: Color(0xFFAD4804), // override
    liveSubtle: Color(0x1ABD4F05), // live-subtle
    liveFill: Color(0xFFA33F04), // override
    onLive: Color(0xFFFFFFFF), // override
    success: Color(0xFF077461), // override
    successSubtle: Color(0x1A0F9B80), // success-subtle
    warning: Color(0xFF8C5F0E), // override
    warningSubtle: Color(0x1AB8801C), // warning-subtle
    danger: Color(0xFFBE3440), // override
    dangerDeep: Color(0xFFBE3440), // override
    onDanger: Color(0xFFFFFFFF), // on-danger
    dangerSubtle: Color(0x17D03F4B), // danger-subtle
    info: Color(0xFF0B8FD4), // info
    infoSubtle: Color(0x1A0B8FD4), // info-subtle
    border: Color(0x29545E7E), // border
    borderStrong: Color(0x3D545E7E), // border-strong
    borderFocus: Color(0x5C6A4DE4), // border-focus
    scrim: Color(0xCC050508), // override
  ),
  darkStates: StateTokens(
    start: StateColors(
      band: Color(0xFF2D3047),
      ink: Color(0xFFFFFFFF),
      soft: Color(0xFF23253A),
      deep: Color(0xFFC9CBE0),
    ), // st-start
    ready: StateColors(
      band: Color(0xFF077461),
      ink: Color(0xFFFFFFFF),
      soft: Color(0xFF0E2B26),
      deep: Color(0xFF3FCF9E),
    ), // st-ready
    coming: StateColors(
      band: Color(0xFF0A6FAE),
      ink: Color(0xFFFFFFFF),
      soft: Color(0xFF0D2636),
      deep: Color(0xFF56B8F0),
    ), // st-coming
    onCall: StateColors(
      band: Color(0xFF1D4FB8),
      ink: Color(0xFFFFFFFF),
      soft: Color(0xFF131F3D),
      deep: Color(0xFF8FB0FF),
    ), // st-oncall
    happened: StateColors(
      band: Color(0xFF6A4DE4),
      ink: Color(0xFFFFFFFF),
      soft: Color(0xFF1F1A3A),
      deep: Color(0xFFB9A8FF),
    ), // st-happened
    onBreak: StateColors(
      band: Color(0xFFF0B548),
      ink: Color(0xFF2E1D00),
      soft: Color(0xFF32270F),
      deep: Color(0xFFE8A63F),
    ), // st-break
    over: StateColors(
      band: Color(0xFFC2410C),
      ink: Color(0xFFFFFFFF),
      soft: Color(0xFF36190C),
      deep: Color(0xFFFF9A6B),
    ), // st-over
    problem: StateColors(
      band: Color(0xFFBE3440),
      ink: Color(0xFFFFFFFF),
      soft: Color(0xFF371418),
      deep: Color(0xFFEF6B6B),
    ), // st-problem
    quiet: StateColors(
      band: Color(0xFF4A5165),
      ink: Color(0xFFFFFFFF),
      soft: Color(0xFF1F2128),
      deep: Color(0xFFB4B4C2),
    ), // st-quiet
    go: Color(0xFF077461), // st-go
    goEdge: Color(0xFF05574A), // st-go-shadow
    stop: Color(0xFFBE3440), // st-stop
    stopEdge: Color(0xFF942631), // st-stop-shadow
    onGo: Color(0xFFFFFFFF), // st-go-ink
    onStop: Color(0xFFFFFFFF), // st-stop-ink
    recording: Color(0xFFFF6B6B), // override
  ),
  lightStates: StateTokens(
    start: StateColors(
      band: Color(0xFF2D3047),
      ink: Color(0xFFFFFFFF),
      soft: Color(0xFFECEEF4),
      deep: Color(0xFF2D3047),
    ), // st-start
    ready: StateColors(
      band: Color(0xFF077461),
      ink: Color(0xFFFFFFFF),
      soft: Color(0xFFE1F4EF),
      deep: Color(0xFF06614F),
    ), // st-ready
    coming: StateColors(
      band: Color(0xFF0A6FAE),
      ink: Color(0xFFFFFFFF),
      soft: Color(0xFFE2F1FB),
      deep: Color(0xFF085C91),
    ), // st-coming
    onCall: StateColors(
      band: Color(0xFF1D4FB8),
      ink: Color(0xFFFFFFFF),
      soft: Color(0xFFE6EDFB),
      deep: Color(0xFF1A45A0),
    ), // st-oncall
    happened: StateColors(
      band: Color(0xFF6A4DE4),
      ink: Color(0xFFFFFFFF),
      soft: Color(0xFFEFEBFD),
      deep: Color(0xFF5A40CE),
    ), // st-happened
    onBreak: StateColors(
      band: Color(0xFFF0B548),
      ink: Color(0xFF2E1D00),
      soft: Color(0xFFFDF3DC),
      deep: Color(0xFF7A4F06),
    ), // st-break
    over: StateColors(
      band: Color(0xFFC2410C),
      ink: Color(0xFFFFFFFF),
      soft: Color(0xFFFDE9DF),
      deep: Color(0xFFA33608),
    ), // st-over
    problem: StateColors(
      band: Color(0xFFBE3440),
      ink: Color(0xFFFFFFFF),
      soft: Color(0xFFFBE6E8),
      deep: Color(0xFFA82A36),
    ), // st-problem
    quiet: StateColors(
      band: Color(0xFF4A5165),
      ink: Color(0xFFFFFFFF),
      soft: Color(0xFFECEEF2),
      deep: Color(0xFF3D4356),
    ), // st-quiet
    go: Color(0xFF077461), // st-go
    goEdge: Color(0xFF05574A), // st-go-shadow
    stop: Color(0xFFBE3440), // st-stop
    stopEdge: Color(0xFF942631), // st-stop-shadow
    onGo: Color(0xFFFFFFFF), // st-go-ink
    onStop: Color(0xFFFFFFFF), // st-stop-ink
    recording: Color(0xFFFF6B6B), // override
  ),
);

/// Newsprint: Black ink on white paper, one Klein blue for actions and links, acid lime only for live.
const newsprintPalette = AppPalette(
  id: 'newsprint',
  name: 'Newsprint',
  radius: 4,
  elevation: PaletteElevation.flat,
  dark: AppTokens(
    bgPrimary: Color(0xFF0D0D0D), // bg-primary
    bgSecondary: Color(0xFF161616), // bg-secondary
    bgTertiary: Color(0xFF202020), // bg-tertiary
    bgElevated: Color(0xFF292929), // bg-elevated
    textPrimary: Color(0xFFF3F3F0), // text-primary
    textSecondary: Color(0xFFBDBDB8), // text-secondary
    textMuted: Color(0xFF93938E), // text-muted
    accent: Color(0xFF8FA2FF), // accent
    accentHover: Color(0xFFB3C0FF), // accent-hover
    accentSubtle: Color(0x1F8FA2FF), // accent-subtle
    accentFill: Color(0xFF3352FF), // accent-fill
    onAccent: Color(0xFFFFFFFF), // on-accent
    live: Color(0xFFC5FF2E), // live
    liveSubtle: Color(0x24C5FF2E), // live-subtle
    liveFill: Color(0x1FC5FF2E), // live-fill
    onLive: Color(0xFFC5FF2E), // on-live
    success: Color(0xFF3FCF7E), // success
    successSubtle: Color(0x1F3FCF7E), // success-subtle
    warning: Color(0xFFF0B13C), // warning
    warningSubtle: Color(0x1FF0B13C), // warning-subtle
    danger: Color(0xFFFF6B7A), // danger
    dangerDeep: Color(0xFFD7193A), // danger-fill
    onDanger: Color(0xFFFFFFFF), // on-danger
    dangerSubtle: Color(0x1FFF5A6A), // danger-subtle
    info: Color(0xFF5CB6FF), // info
    infoSubtle: Color(0x1F5CB6FF), // info-subtle
    border: Color(0x1FFFFFFF), // border
    borderStrong: Color(0x4DFFFFFF), // border-strong
    borderFocus: Color(0xFF8FA2FF), // border-focus
    scrim: Color(0x99000000), // scrim
  ),
  light: AppTokens(
    bgPrimary: Color(0xFFF3F3F0), // bg-primary
    bgSecondary: Color(0xFFFFFFFF), // bg-secondary
    bgTertiary: Color(0xFFE8E8E4), // bg-tertiary
    bgElevated: Color(0xFFFAFAF8), // bg-elevated
    textPrimary: Color(0xFF0D0D0D), // text-primary
    textSecondary: Color(0xFF3A3A3A), // text-secondary
    textMuted: Color(0xFF5E5E5E), // text-muted
    accent: Color(0xFF1F3BD6), // accent
    accentHover: Color(0xFF172CA3), // accent-hover
    accentSubtle: Color(0x141F3BD6), // accent-subtle
    accentFill: Color(0xFF1F3BD6), // accent-fill
    onAccent: Color(0xFFFFFFFF), // on-accent
    live: Color(0xFF3F5F00), // live
    liveSubtle: Color(0x1F3F5F00), // live-subtle
    liveFill: Color(0xFF0D0D0D), // live-fill
    onLive: Color(0xFFC5FF2E), // on-live
    success: Color(0xFF117542), // success
    successSubtle: Color(0x1A117542), // success-subtle
    warning: Color(0xFF8D5B00), // warning
    warningSubtle: Color(0x1A8D5B00), // warning-subtle
    danger: Color(0xFFBD0E2B), // danger
    dangerDeep: Color(0xFFC8102E), // danger-fill
    onDanger: Color(0xFFFFFFFF), // on-danger
    dangerSubtle: Color(0x14C8102E), // danger-subtle
    info: Color(0xFF0A6AA8), // info
    infoSubtle: Color(0x1A0A6AA8), // info-subtle
    border: Color(0x24000000), // border
    borderStrong: Color(0x8C0D0D0D), // border-strong
    borderFocus: Color(0xFF1F3BD6), // border-focus
    scrim: Color(0x730D0D0D), // scrim
  ),
  darkStates: StateTokens(
    start: StateColors(
      band: Color(0xFFD9D9D4),
      ink: Color(0xFF0D0D0D),
      soft: Color(0xFF222222),
      deep: Color(0xFFD9D9D4),
    ), // st-start
    ready: StateColors(
      band: Color(0xFF30A862),
      ink: Color(0xFF0D0D0D),
      soft: Color(0xFF10261A),
      deep: Color(0xFF3FCF7E),
    ), // st-ready
    coming: StateColors(
      band: Color(0xFF0D0D0D),
      ink: Color(0xFFC5FF2E),
      soft: Color(0xFF1E2609),
      deep: Color(0xFFC5FF2E),
    ), // st-coming
    onCall: StateColors(
      band: Color(0xFF5CB6FF),
      ink: Color(0xFF0D0D0D),
      soft: Color(0xFF0F2433),
      deep: Color(0xFF5CB6FF),
    ), // st-oncall
    happened: StateColors(
      band: Color(0xFF1F3BD6),
      ink: Color(0xFFFFFFFF),
      soft: Color(0xFF171C3D),
      deep: Color(0xFF8FA2FF),
    ), // st-happened
    onBreak: StateColors(
      band: Color(0xFFF0B13C),
      ink: Color(0xFF0D0D0D),
      soft: Color(0xFF2D230E),
      deep: Color(0xFFF0B13C),
    ), // st-break
    over: StateColors(
      band: Color(0xFFC2410C),
      ink: Color(0xFFFFFFFF),
      soft: Color(0xFF331A0D),
      deep: Color(0xFFFF9A6B),
    ), // st-over
    problem: StateColors(
      band: Color(0xFFA80D26),
      ink: Color(0xFFFFFFFF),
      soft: Color(0xFF34141A),
      deep: Color(0xFFFF5A6A),
    ), // st-problem
    quiet: StateColors(
      band: Color(0xFF3A3A3A),
      ink: Color(0xFFFFFFFF),
      soft: Color(0xFF1E1E1E),
      deep: Color(0xFFBDBDB8),
    ), // st-quiet
    go: Color(0xFF1A7F45), // st-go
    goEdge: Color(0xFF13603A), // st-go-shadow
    stop: Color(0xFFC8102E), // st-stop
    stopEdge: Color(0xFFA80D26), // st-stop-shadow
    onGo: Color(0xFFFFFFFF), // st-go-ink
    onStop: Color(0xFFFFFFFF), // st-stop-ink
    recording: Color(0xFFA80D26), // st-recording
  ),
  lightStates: StateTokens(
    start: StateColors(
      band: Color(0xFFD9D9D4),
      ink: Color(0xFF0D0D0D),
      soft: Color(0xFFEDEDEA),
      deep: Color(0xFF2B2B2B),
    ), // st-start
    ready: StateColors(
      band: Color(0xFF30A862),
      ink: Color(0xFF0D0D0D),
      soft: Color(0xFFE4F1E9),
      deep: Color(0xFF117542),
    ), // st-ready
    coming: StateColors(
      band: Color(0xFF0D0D0D),
      ink: Color(0xFFC5FF2E),
      soft: Color(0xFFE9EEDF),
      deep: Color(0xFF3F5F00),
    ), // st-coming
    onCall: StateColors(
      band: Color(0xFF5CB6FF),
      ink: Color(0xFF0D0D0D),
      soft: Color(0xFFE2EFF9),
      deep: Color(0xFF0A6AA8),
    ), // st-oncall
    happened: StateColors(
      band: Color(0xFF1F3BD6),
      ink: Color(0xFFFFFFFF),
      soft: Color(0xFFE8EBFB),
      deep: Color(0xFF1F3BD6),
    ), // st-happened
    onBreak: StateColors(
      band: Color(0xFFF0B13C),
      ink: Color(0xFF0D0D0D),
      soft: Color(0xFFFBF0D9),
      deep: Color(0xFF8D5B00),
    ), // st-break
    over: StateColors(
      band: Color(0xFFC2410C),
      ink: Color(0xFFFFFFFF),
      soft: Color(0xFFFBE7DC),
      deep: Color(0xFFA33608),
    ), // st-over
    problem: StateColors(
      band: Color(0xFFA80D26),
      ink: Color(0xFFFFFFFF),
      soft: Color(0xFFFBE4E7),
      deep: Color(0xFFC8102E),
    ), // st-problem
    quiet: StateColors(
      band: Color(0xFF3A3A3A),
      ink: Color(0xFFFFFFFF),
      soft: Color(0xFFECECEA),
      deep: Color(0xFF3A3A3A),
    ), // st-quiet
    go: Color(0xFF1A7F45), // st-go
    goEdge: Color(0xFF13603A), // st-go-shadow
    stop: Color(0xFFC8102E), // st-stop
    stopEdge: Color(0xFFA80D26), // st-stop-shadow
    onGo: Color(0xFFFFFFFF), // st-go-ink
    onStop: Color(0xFFFFFFFF), // st-stop-ink
    recording: Color(0xFFA80D26), // st-recording
  ),
);

/// Every palette, by id, in the source registry's order.
const palettes = <String, AppPalette>{
  'classic': classicPalette,
  'newsprint': newsprintPalette,
};

/// The source's `DEFAULT_PALETTE_ID`: the palette a build paints with unless `PALETTE` names another.
const defaultPaletteId = 'newsprint';

const Object _unknownPaletteId = paletteId;

/// The palette this build paints with: `palettes[paletteId]` as a constant. An unknown
/// `PALETTE` fails the build here (a constant cast of the id).
const AppPalette activePalette = paletteId == 'classic'
    ? classicPalette
    : paletteId == 'newsprint'
    ? newsprintPalette
    : _unknownPaletteId as AppPalette;

/// [activePalette]'s base radius, as a constant for [Radii].
const double activeRadius = paletteId == 'classic'
    ? 8
    : paletteId == 'newsprint'
    ? 4
    : _unknownPaletteId as double;
