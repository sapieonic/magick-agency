import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../core/ring/station_ring.dart' show ringNoticeProvider;
import '../core/softphone/softphone_view.dart' show softphoneAvailabilityProvider;
import '../core/station/station_signals.dart';
import '../core/station/station_view.dart' show supervisorMessagesProvider;
import '../features/calls/my_calls_copy.dart' show MyCallsCopy;
import '../features/calls/my_calls_sheets.dart';
import '../features/missed/missed_access.dart';
import '../features/ring/ring_notice_banner.dart';
import '../features/station/supervisor_message_banner.dart';
import 'routes.dart';

/// The shell's branches, in the router's order (`routerProvider`). The set is
/// fixed, so a branch's index never moves; the Phone branch is simply not a
/// destination while the soft phone is not available to the agent.
abstract final class ShellBranch {
  static const station = 0;
  static const phone = 1;
  static const performance = 2;
  static const calls = 3;
  static const me = 4;
}

/// The branch behind each tab, in tab order: Station · Phone · Performance ·
/// My calls · Me, without Phone when [phone] is false. A tab's index is its
/// position here; a branch's tab is `indexOf(branch)`.
@visibleForTesting
List<int> shellTabBranches({required bool phone}) => [
      ShellBranch.station,
      if (phone) ShellBranch.phone,
      ShellBranch.performance,
      ShellBranch.calls,
      ShellBranch.me,
    ];

/// The most a tab label's text scales (Material's `NavigationBar` clamps it here).
const _maxTabLabelScale = 1.3;

/// Whether [label] fits one line in a tab [width] wide, as `NavigationBar` sets
/// it (its text scaling clamped to [_maxTabLabelScale]). `NavigationBar` takes a
/// plain string and wraps a long one onto a second line, so a label that does
/// not fit is swapped for its short form instead: five tabs on a 360 dp phone
/// leave about 72 dp each, which "Performance" overruns at normal text size.
@visibleForTesting
bool tabLabelFits(String label, {required double width, required TextStyle? style, required TextScaler textScaler}) {
  final painter = TextPainter(
    text: TextSpan(text: label, style: style),
    textDirection: TextDirection.ltr,
    textScaler: textScaler.clamp(maxScaleFactor: _maxTabLabelScale),
    maxLines: 1,
  )..layout();
  final fits = painter.width <= width - 4 && !painter.didExceedMaxLines;
  painter.dispose();
  return fits;
}

/// The tabbed shell: Station · Phone · Performance · My calls · Me (Phone only
/// while the soft phone is available, `softphoneAvailabilityProvider`).
///
/// The rules that move the agent (a call takes the screen; an owed soft-phone
/// outcome holds; on duty on a campaign and not on a break, the agent stays on
/// the station) are the router's (`stationRedirect` in router.dart), so they
/// hold on every route. The shell shows them:
/// * the tab bar hides while a call (a campaign call, or a soft-phone call on
///   the line) is on screen;
/// * while a soft-phone call owes its outcome the bar stays, and every tab but
///   the session's own is disabled, with the reason;
/// * on duty on a campaign and not on a break, the other tabs (Phone too) are
///   disabled, with the reason, except My calls, which opens over the station
///   (`my_calls_sheets.dart`);
/// * while on a campaign, the Station tab opens the station, not the campaign
///   list; on the soft phone, so does the Phone tab (the soft phone is in the
///   station then). With a soft-phone session the Station tab is the campaign
///   list, which says the soft phone is open.
///
/// A supervisor's message (floor assist) shows above the tab, on every tab and over a call, until
/// the agent dismisses it (`SupervisorMessageBanner`).
///
/// My calls carries the open Missed calls as a badge (`missedCallsAccessProvider`):
/// the Missed list is a segment of that tab, not a tab of its own. Held on the
/// station, My calls stays open: it opens My calls in a sheet over the station
/// (`my_calls_sheets.dart`, as the console opens it in a new browser tab) and
/// moves the agent nowhere. (Until 2026-12-21 it opened only the Missed list
/// there, IQ48, and was closed for an agent without Missed calls.)
class AppShell extends ConsumerWidget {
  const AppShell({super.key, required this.shell});

  final StatefulNavigationShell shell;

  /// Why a tab is disabled while on duty on a campaign, for a long press and
  /// for screen readers.
  static const heldReason = 'Take a break or leave the station to open this';

  /// Why a tab is disabled while a soft-phone call owes its outcome.
  static const owedReason = 'Save this call’s outcome to open this';

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final signals = ref.watch(stationSignalsProvider);
    final home = signals.home;
    // The session's own screen is always a destination, whatever the
    // availability read says (it may not have answered yet after a restart).
    final phoneShown = ref.watch(softphoneAvailabilityProvider.select((a) => a.visible)) || home == StationHome.phone;
    final branches = shellTabBranches(phone: phoneShown);
    final campaign = signals.sessionKind == StationSessionKind.campaign;
    final held = campaign && signals.holdsStation;
    final owed = signals.outcomeOwed;
    final missedBadge = ref.watch(missedCallsAccessProvider.select((a) => a.badge));
    // Held on the station, My calls opens over the station.
    final callsOnDuty = held;

    // The tabs that lead to the session's own screen: the only ones open while
    // an owed outcome holds the agent. On the soft phone, Phone leads to the station.
    bool leadsHome(int branch) => switch (home) {
          StationHome.phone => branch == ShellBranch.phone,
          StationHome.station => branch == ShellBranch.station || (signals.onSoftphone && branch == ShellBranch.phone),
          null => false,
        };

    String? closedBecause(int branch) {
      if (owed && home != null) return leadsHome(branch) ? null : owedReason;
      if (held) return branch == ShellBranch.station || branch == ShellBranch.calls ? null : heldReason;
      return null;
    }

    final tabWidth = MediaQuery.sizeOf(context).width / branches.length;
    final labelStyle = Theme.of(context).navigationBarTheme.labelTextStyle?.resolve(const {WidgetState.selected});
    final textScaler = MediaQuery.textScalerOf(context);
    String fitted(String full, String short) =>
        tabLabelFits(full, width: tabWidth, style: labelStyle, textScaler: textScaler) ? full : short;

    NavigationDestination destination(int branch) {
      final reason = closedBecause(branch);
      final (icon, selected, label) = switch (branch) {
        ShellBranch.station => (Icons.call_outlined, Icons.call, 'Station'),
        ShellBranch.phone => (Icons.dialpad_outlined, Icons.dialpad, 'Phone'),
        ShellBranch.performance => (Icons.bar_chart_outlined, Icons.bar_chart, fitted('Performance', 'Stats')),
        ShellBranch.calls => (Icons.list_alt_outlined, Icons.list_alt, fitted('My calls', 'Calls')),
        _ => (Icons.person_outline, Icons.person, 'Me'),
      };
      Widget badged(IconData data) => branch == ShellBranch.calls && missedBadge.isNotEmpty
          ? Badge(key: const Key('tab-missed-badge'), label: Text(missedBadge), child: Icon(data))
          : Icon(data);
      return NavigationDestination(
        icon: badged(icon),
        selectedIcon: badged(selected),
        label: label,
        enabled: reason == null,
        tooltip: reason ?? (callsOnDuty && branch == ShellBranch.calls ? MyCallsCopy.onDutyTab : null),
      );
    }

    final selectedTab = branches.indexOf(shell.currentIndex);
    // Mode B's notice (why the phone stopped ringing, a ring that could not be taken) sits above
    // the tab bar on every tab, and alone while a call hides the bar.
    final ringNotice = ref.watch(ringNoticeProvider);
    final bar = signals.callActive
          ? null
          : NavigationBar(
              // A hidden branch is never current for long: the router sends `/phone` home.
              selectedIndex: selectedTab < 0 ? 0 : selectedTab,
              onDestinationSelected: (i) {
                final branch = branches[i];
                if (closedBecause(branch) != null) return;
                if (callsOnDuty && branch == ShellBranch.calls) {
                  ref.read(myCallsOnDutyOpenerProvider)(context);
                  return;
                }
                final campaignId = signals.campaignId;
                final toStation = campaign &&
                    signals.onDuty &&
                    campaignId != null &&
                    (branch == ShellBranch.station || (branch == ShellBranch.phone && signals.onSoftphone));
                if (toStation) {
                  context.go(Routes.station(campaignId));
                  return;
                }
                shell.goBranch(branch, initialLocation: branch == shell.currentIndex);
              },
              destinations: [for (final b in branches) destination(b)],
            );
    return Scaffold(
      body: ShellContent(child: shell),
      bottomNavigationBar: switch ((ringNotice, bar)) {
        (null, _) => bar,
        (final String notice, null) => SafeArea(top: false, child: RingNoticeBanner(text: notice)),
        (final String notice, final NavigationBar bar) =>
          Column(mainAxisSize: MainAxisSize.min, children: [RingNoticeBanner(text: notice), bar]),
      },
    );
  }
}

/// The shell's `Scaffold` body: a supervisor's message (floor assist, LF5), when there is one, at
/// the top of every tab, over a call too, and the tab ([child]) under it, in a [ShellBody]. The
/// banner takes the status bar's inset, and the tab below it no longer needs it. It is told the
/// body's height (the keyboard and the tab bar already off it) and takes at most about a third of
/// what is left under the status bar, its one row while the keyboard is up, so the tab keeps the
/// rest (LF36). The test harnesses' shell (`ShellScaffold`) uses it too.
class ShellContent extends ConsumerWidget {
  const ShellContent({super.key, required this.child});

  final Widget child;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final messageShown = ref.watch(supervisorMessagesProvider.select((m) => m.isNotEmpty));
    return LayoutBuilder(
      builder: (_, body) => Column(
        children: [
          if (messageShown)
            ConstrainedBox(
              constraints: BoxConstraints(maxHeight: body.maxHeight),
              child: const SafeArea(bottom: false, child: SupervisorMessageBanner()),
            ),
          Expanded(key: const ValueKey('shell-body'), child: ShellBody(removeTop: messageShown, child: child)),
        ],
      ),
    );
  }
}

/// The tab under the shell's tab bar: [child] with the `MediaQuery` the shell's `Scaffold` gives
/// its body, less the status bar's inset while [removeTop] (a supervisor's message above the tab
/// takes it).
///
/// It reads that `MediaQuery` from its own place in the tree, under the `Scaffold`. The `Scaffold`
/// ends its body at the top of the on-screen keyboard (or of the tab bar) and takes the keyboard's
/// inset, and the bottom inset the tab bar covers, out of its body's `MediaQuery`. Built from a
/// context above the `Scaffold` (the shell's own), the tab would get them back: every `Scaffold`
/// in a tab would then make room for the keyboard a second time, and the page would end a
/// keyboard's height above the keyboard, an empty grey band between them. [ShellContent] nests
/// the tab with it, in the app and in the test harnesses' shell (`ShellScaffold`), so they lay a
/// tab out as the app does.
class ShellBody extends StatelessWidget {
  const ShellBody({super.key, required this.removeTop, required this.child});

  final bool removeTop;
  final Widget child;

  @override
  Widget build(BuildContext context) => MediaQuery.removePadding(context: context, removeTop: removeTop, child: child);
}
