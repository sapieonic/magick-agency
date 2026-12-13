import 'package:agency_wire/agency_wire.dart' show TenantAccessAudience, TenantAccessView;
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../app/theme/tokens.dart';
import '../../../core/access/tenant_access.dart';
import '../../../core/access/tenant_access_copy.dart';
import '../../../core/station/station_view.dart';
import '../../../ui/primitives.dart';
import '../logic/format.dart';
import '../station_copy.dart';
import '../station_providers.dart';

/// The small, self-selecting pieces every station phase shares. Each watches
/// only its own slice of the station, so a notes keystroke or a timer never
/// rebuilds them.

// ─── The organisation's account on hold (docs/tenant-access.md) ───────────────

/// The organisation's account is on hold: the agent's line (or, for a user who is staff in this
/// workspace, the super admin's message and since when). It cannot be dismissed and stays while
/// the hold does; it goes the moment access is restored ([tenantAccessProvider]). On every screen:
/// the station (first under the band), the pre-flight, My campaigns, the Phone tab, My calls,
/// Missed, customer history, My contacts, My performance and Me.
class TenantAccessBanner extends ConsumerWidget {
  const TenantAccessBanner({super.key, this.padding = const EdgeInsets.only(bottom: Space.md)});

  final EdgeInsetsGeometry padding;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final view = ref.watch(tenantAccessProvider);
    if (view == null) return const SizedBox.shrink();
    return Padding(padding: padding, child: TenantAccessCard(view: view));
  }
}

/// The banner's card for [view]: its message, and for staff "On hold since …".
class TenantAccessCard extends StatelessWidget {
  const TenantAccessCard({super.key, required this.view});

  final TenantAccessView view;

  @override
  Widget build(BuildContext context) {
    final t = context.tokens;
    final text = Theme.of(context).textTheme;
    final since = view.audience == TenantAccessAudience.staff ? TenantAccessCopy.onHoldSince(view.since) : null;
    // A status, said politely when it appears or its words change (the web's role="status").
    return Semantics(
      container: true,
      liveRegion: true,
      child: AppCard(
        key: const Key('tenant-access-banner'),
        color: t.warningSubtle,
        borderColor: t.warning.withValues(alpha: 0.4),
        padding: const EdgeInsets.symmetric(horizontal: Space.md, vertical: Space.sm),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Padding(
              padding: const EdgeInsets.only(top: 2),
              child: Icon(Icons.pause_circle_outline, size: 20, color: t.warning),
            ),
            const SizedBox(width: Space.sm),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                mainAxisSize: MainAxisSize.min,
                children: [
                  Text(view.message, key: const Key('tenant-access-message'), style: text.titleSmall!.copyWith(color: t.warning)),
                  if (since != null) ...[
                    const SizedBox(height: 2),
                    Text(since, key: const Key('tenant-access-since'), style: text.bodySmall),
                  ],
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// "Not available while on hold" beside a control the hold turned off: a greyed button alone
/// reads as broken.
class OnHoldNote extends StatelessWidget {
  const OnHoldNote({super.key, this.padding = const EdgeInsets.only(top: Space.xs), this.textAlign = TextAlign.center});

  final EdgeInsetsGeometry padding;
  final TextAlign textAlign;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: padding,
      child: Text(
        TenantAccessCopy.notAvailable,
        key: const Key('on-hold-note'),
        textAlign: textAlign,
        style: Theme.of(context).textTheme.bodySmall,
      ),
    );
  }
}

/// "Slow internet": pings are arriving late (two or more missed) while the line is still open. One
/// line under the band; a line that is down is a screen of its own (Internet problem, Call problem).
class WeakConnectionLine extends ConsumerWidget {
  const WeakConnectionLine({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final weak = ref.watch(stationViewProvider.select((v) => v != null && v.weakConnection && v.link == StationLink.open));
    if (!weak) return const SizedBox.shrink();
    final t = context.tokens;
    return Padding(
      padding: const EdgeInsets.only(bottom: Space.md),
      child: AppCard(
        key: const Key('weak-connection'),
        color: t.warningSubtle,
        borderColor: t.warning.withValues(alpha: 0.4),
        padding: const EdgeInsets.symmetric(horizontal: Space.md, vertical: Space.sm),
        child: Row(
          children: [
            Icon(Icons.network_check, size: 20, color: t.warning),
            const SizedBox(width: Space.sm),
            Expanded(child: Text(StationCopy.internetSlow, style: Theme.of(context).textTheme.titleSmall!.copyWith(color: t.warning))),
          ],
        ),
      ),
    );
  }
}

/// "Monitoring and recording": the info button on the station's header and the soft phone's,
/// opening [showStationInfoSheet]. Its host shows it only while listening is on
/// ([stationListenNoticeProvider]).
class ListenInfoButton extends StatelessWidget {
  const ListenInfoButton({super.key});

  @override
  Widget build(BuildContext context) {
    return IconButton(
      tooltip: StationCopy.listenInfo,
      icon: const Icon(Icons.info_outline),
      onPressed: () => showStationInfoSheet(context),
    );
  }
}

/// The standing line said once, in place (docs/listening.md LS2): the first time this agent
/// opens the station or the soft phone on this phone for an account while listening is on, until
/// they tap Got it ([listenFirstNoticeProvider]). An agent who never opens the info button is
/// still told. Copy only; it says nothing about any call. [onCall]: the call's band has no info
/// button, so the notice says where to find it between calls rather than "at the top of the screen".
class ListenFirstNoticeCard extends ConsumerWidget {
  const ListenFirstNoticeCard({super.key, this.onCall = false});

  final bool onCall;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    if (!ref.watch(listenFirstNoticeProvider)) return const SizedBox.shrink();
    final t = context.tokens;
    final text = Theme.of(context).textTheme;
    return Padding(
      padding: const EdgeInsets.only(bottom: Space.md),
      child: AppCard(
        key: const Key('listen-first-notice'),
        color: t.accentSubtle,
        borderColor: t.accent.withValues(alpha: 0.4),
        padding: const EdgeInsets.fromLTRB(Space.md, Space.sm, Space.md, Space.xs),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          mainAxisSize: MainAxisSize.min,
          children: [
            Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Padding(
                  padding: const EdgeInsets.only(top: 2),
                  child: Icon(Icons.headset_mic_outlined, size: 18, color: t.accentHover),
                ),
                const SizedBox(width: Space.sm),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      Text(StationCopy.listenNotice, style: text.titleSmall),
                      const SizedBox(height: 2),
                      Text(onCall ? StationCopy.listenFirstDetailOnCall : StationCopy.listenFirstDetail, style: text.bodySmall),
                    ],
                  ),
                ),
              ],
            ),
            Align(
              alignment: AlignmentDirectional.centerEnd,
              child: TextButton(
                onPressed: () => ref.read(listenFirstNoticeProvider.notifier).dismiss(),
                child: const Text(StationCopy.listenFirstDismiss),
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// The "Monitoring and recording" sheet: the standing line that a supervisor may listen
/// (docs/listening.md LS2), the console's words. Copy only; it reads no call and changes nothing.
Future<void> showStationInfoSheet(BuildContext context) {
  return showModalBottomSheet<void>(
    context: context,
    useSafeArea: true,
    builder: (context) {
      final text = Theme.of(context).textTheme;
      return Padding(
        key: const Key('station-info-sheet'),
        padding: const EdgeInsets.fromLTRB(Space.lg, Space.md, Space.lg, Space.xl),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Semantics(header: true, child: Text(StationCopy.listenInfo, style: text.titleLarge)),
            const SizedBox(height: Space.sm),
            Text(StationCopy.listenNotice, style: text.bodyMedium),
          ],
        ),
      );
    },
  );
}

class _Banner extends StatelessWidget {
  const _Banner({super.key, required this.color, required this.background, required this.title, this.body, this.leading, this.action});

  final Color color;
  final Color background;
  final String title;
  final String? body;
  final Widget? leading;
  final Widget? action;

  @override
  Widget build(BuildContext context) {
    final text = Theme.of(context).textTheme;
    return Padding(
      padding: const EdgeInsets.only(bottom: Space.md),
      child: AppCard(
        color: background,
        borderColor: color.withValues(alpha: 0.4),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          mainAxisSize: MainAxisSize.min,
          children: [
            Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                if (leading != null) ...[Padding(padding: const EdgeInsets.only(top: 2), child: leading), const SizedBox(width: Space.sm)],
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      Text(title, style: text.titleSmall!.copyWith(color: color)),
                      if (body != null) ...[const SizedBox(height: 2), Text(body!, style: text.bodySmall)],
                    ],
                  ),
                ),
              ],
            ),
            if (action != null) ...[const SizedBox(height: Space.sm), Align(alignment: AlignmentDirectional.centerStart, child: action)],
          ],
        ),
      ),
    );
  }
}

/// "Your microphone is blocked — the customer cannot hear you." Silence is
/// the one failure that does not announce itself, so it says what is broken
/// and what to do, and offers Settings when that is the fix.
class MicProblemBanner extends ConsumerWidget {
  const MicProblemBanner({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final problem = ref.watch(stationViewProvider.select((v) => v?.audio.micProblem ?? MicProblem.none));
    if (problem == MicProblem.none) return const SizedBox.shrink();
    final t = context.tokens;
    final text = Theme.of(context).textTheme;
    return Semantics(
      liveRegion: true,
      child: _Banner(
        key: const Key('mic-problem'),
        color: t.danger,
        background: t.dangerSubtle,
        leading: Icon(Icons.mic_off, color: t.danger),
        title: StationCopy.micHeadline(problem),
        body: StationCopy.micRemedy(problem),
        action: problem == MicProblem.permissionDenied
            ? OutlinedButton(
                onPressed: () => ref.read(stationOpenSettingsProvider)(),
                child: Text(StationCopy.openSettings, style: text.labelLarge),
              )
            : null,
      ),
    );
  }
}

/// What ended while the agent's socket was away. The server hands it over
/// once, so it stays until the agent dismisses it.
class MissedReleaseCard extends ConsumerWidget {
  const MissedReleaseCard({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final missed = ref.watch(stationViewProvider.select((v) => v?.missedRelease));
    if (missed == null) return const SizedBox.shrink();
    final t = context.tokens;
    final text = Theme.of(context).textTheme;
    return Padding(
      padding: const EdgeInsets.only(bottom: Space.md),
      child: AppCard(
        key: const Key('missed-release'),
        borderColor: t.warning.withValues(alpha: 0.4),
        padding: const EdgeInsets.fromLTRB(Space.md, Space.sm, Space.xs, Space.sm),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Expanded(
              child: Padding(
                padding: const EdgeInsets.only(top: Space.xs),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(missed.headline, key: const Key('missed-release-line'), style: text.titleSmall),
                    if (missed.detail.isNotEmpty) ...[
                      const SizedBox(height: 2),
                      Text(missed.detail, style: text.bodySmall),
                    ],
                  ],
                ),
              ),
            ),
            IconButton(
              tooltip: StationCopy.dismiss,
              icon: const Icon(Icons.close),
              onPressed: () => ref.read(stationActionsProvider).dismissMissedRelease(),
            ),
          ],
        ),
      ),
    );
  }
}

/// The last refused action, beside the buttons the agent just pressed. Never
/// a toast: an agent must not walk away believing something worked.
class ActionErrorLine extends ConsumerWidget {
  const ActionErrorLine({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final error = ref.watch(stationViewProvider.select((v) => v?.actionError));
    final t = context.tokens;
    final text = Theme.of(context).textTheme;
    return AnimatedSize(
      duration: MediaQuery.disableAnimationsOf(context) ? Duration.zero : const Duration(milliseconds: 180),
      alignment: Alignment.topCenter,
      child: error == null
          ? const SizedBox(width: double.infinity)
          : Padding(
              padding: const EdgeInsets.only(bottom: Space.sm),
              child: Semantics(
                liveRegion: true,
                container: true,
                child: AppCard(
                  key: const Key('action-error'),
                  color: t.dangerSubtle,
                  borderColor: t.danger.withValues(alpha: 0.4),
                  padding: const EdgeInsets.fromLTRB(Space.md, Space.xs, Space.xs, Space.xs),
                  child: Row(
                    children: [
                      Icon(Icons.error_outline, color: t.danger, size: 20),
                      const SizedBox(width: Space.sm),
                      Expanded(
                        child: Text(error, style: text.bodyMedium!.copyWith(color: t.danger)),
                      ),
                      IconButton(
                        tooltip: StationCopy.dismiss,
                        icon: Icon(Icons.close, color: t.danger),
                        onPressed: () => ref.read(stationActionsProvider).dismissActionError(),
                      ),
                    ],
                  ),
                ),
              ),
            ),
    );
  }
}

/// Dims and disables what cannot work while the socket is not open (the
/// mock's 45% control row). Content stays readable; only actions are gated.
class LinkGate extends ConsumerWidget {
  const LinkGate({super.key, required this.child});

  final Widget child;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final open = ref.watch(stationViewProvider.select((v) => v?.link == StationLink.open));
    return IgnorePointer(
      ignoring: !open,
      child: AnimatedOpacity(
        opacity: open ? 1 : 0.45,
        duration: MediaQuery.disableAnimationsOf(context) ? Duration.zero : const Duration(milliseconds: 160),
        child: child,
      ),
    );
  }
}

/// A button label with a spinner while its action is in flight.
class BusyLabel extends StatelessWidget {
  const BusyLabel({super.key, required this.label, required this.busy, this.color});

  final String label;
  final bool busy;
  final Color? color;

  @override
  Widget build(BuildContext context) {
    if (!busy) return Text(label);
    return Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        SizedBox.square(dimension: 16, child: CircularProgressIndicator(strokeWidth: 2, color: color)),
        const SizedBox(width: Space.sm),
        Flexible(child: Text(label)),
      ],
    );
  }
}

// ─── Above whatever the station shows ───────────────────────────────────────

/// "Your customer is waiting" and why the last inbound call left: first in every station
/// layout's content, above whatever the stage shows (in the scrolling part, so at 200% text it
/// never pushes the pinned action off the screen).
class StationTopNotices extends ConsumerWidget {
  const StationTopNotices({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final waiting = ref.watch(stationViewProvider.select((v) => v?.customerWaiting));
    final notice = ref.watch(stationViewProvider.select((v) => v?.inboundNotice));
    final masked = ref.watch(stationViewProvider.select((v) => v?.maskPhone ?? false));
    if (waiting == null && notice == null) return const SizedBox.shrink();
    return Padding(
      padding: const EdgeInsets.only(bottom: Space.md),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        mainAxisSize: MainAxisSize.min,
        children: [
          if (waiting != null) CustomerWaitingBanner(waiting: waiting, masked: masked),
          if (waiting != null && notice != null) const SizedBox(height: Space.sm),
          if (notice != null) InboundNoticeLine(text: notice),
        ],
      ),
    );
  }
}

/// "Your customer is waiting: Rahul Deshpande": a caller who usually speaks to this agent rang
/// in while they were busy, and is put through to them when this call's work is done.
class CustomerWaitingBanner extends StatelessWidget {
  const CustomerWaitingBanner({super.key, required this.waiting, this.masked = false});

  final CustomerWaitingView waiting;

  /// The campaign masks numbers (AS9): a caller with no name is `98••• ••321`.
  final bool masked;

  @override
  Widget build(BuildContext context) {
    final t = context.tokens;
    final text = Theme.of(context).textTheme;
    final from = waiting.fromE164;
    final who = waiting.name ?? (from == null ? null : stationPhone(from, masked: masked));
    final line = InboundCopy.customerWaiting(who);
    // A live region: said (politely) when it appears and when the caller waiting changes (the
    // label names them), never again on a rebuild with the same words.
    return Semantics(
      container: true,
      liveRegion: true,
      label: '$line. ${InboundCopy.customerWaitingHint}',
      excludeSemantics: true,
      child: AppCard(
        key: const Key('customer-waiting'),
        color: t.accentSubtle,
        borderColor: t.accent.withValues(alpha: 0.4),
        padding: const EdgeInsets.symmetric(horizontal: Space.md, vertical: Space.sm),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Padding(
              padding: const EdgeInsets.only(top: 2),
              child: Icon(Icons.phone_callback, size: 18, color: t.accentHover),
            ),
            const SizedBox(width: Space.sm),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                mainAxisSize: MainAxisSize.min,
                children: [
                  Text(line, style: text.titleSmall!.copyWith(color: t.accentHover)),
                  const SizedBox(height: 2),
                  Text(InboundCopy.customerWaitingHint, style: text.bodySmall),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// Why the last inbound call left without the agent's outcome (30 s).
class InboundNoticeLine extends StatelessWidget {
  const InboundNoticeLine({super.key, required this.text});

  final String text;

  @override
  Widget build(BuildContext context) {
    final t = context.tokens;
    return Semantics(
      liveRegion: true,
      child: AppCard(
        key: const Key('inbound-notice'),
        color: t.warningSubtle,
        borderColor: t.warning.withValues(alpha: 0.4),
        padding: const EdgeInsets.symmetric(horizontal: Space.md, vertical: Space.sm),
        child: Row(
          children: [
            Icon(Icons.info_outline, size: 18, color: t.warning),
            const SizedBox(width: Space.sm),
            Expanded(child: Text(text, style: Theme.of(context).textTheme.bodyMedium)),
          ],
        ),
      ),
    );
  }
}
