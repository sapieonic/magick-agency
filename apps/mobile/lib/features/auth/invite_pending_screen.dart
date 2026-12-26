import 'package:agency_wire/agency_wire.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../app/theme/tokens.dart';
import '../../core/api/api_error.dart';
import '../../core/auth/app_gate.dart';
import '../../ui/primitives.dart';
import 'auth_widgets.dart';
import 'phone_copy.dart';

/// `403 invite_pending`: the number just proved was invited, and nobody is put into an
/// organisation without saying yes to its name (docs/mobile-number-sign-in.md MN6). Accept takes
/// every invitation shown; "Not now" signs out and leaves them open.
class InvitePendingScreen extends ConsumerStatefulWidget {
  const InvitePendingScreen({super.key});

  @override
  ConsumerState<InvitePendingScreen> createState() => _InvitePendingScreenState();
}

enum _Busy { none, accepting, signingOut }

class _InvitePendingScreenState extends ConsumerState<InvitePendingScreen> {
  _Busy _busy = _Busy.none;
  String? _error;

  AppGateNotifier get _gate => ref.read(appGateProvider.notifier);

  Future<void> _accept() async {
    setState(() {
      _busy = _Busy.accepting;
      _error = null;
    });
    String? error;
    try {
      await _gate.acceptInvitations();
    } on ApiError catch (e) {
      error = e.userMessage;
    }
    if (mounted) {
      setState(() {
        _busy = _Busy.none;
        _error = error;
      });
    }
  }

  Future<void> _notNow() async {
    setState(() => _busy = _Busy.signingOut);
    await _gate.signOut();
  }

  @override
  Widget build(BuildContext context) {
    final gate = ref.watch(appGateProvider);
    final invitations = gate is GateInvitePending ? gate.invitations : const <PendingPhoneInvitation>[];
    final phone = gate is GateInvitePending ? gate.phone : null;
    final text = Theme.of(context).textTheme;
    final quiet = text.bodyMedium!.copyWith(color: context.tokens.textSecondary);
    final many = invitations.length > 1;
    return AuthLayout(
      title: many ? PhoneCopy.inviteTitleMany(invitations.length) : PhoneCopy.inviteTitle,
      children: [
        for (final i in invitations) ...[
          AppCard(child: Text(PhoneCopy.invited(i), style: text.bodyLarge)),
          const SizedBox(height: Space.md),
        ],
        if (phone != null) Text(PhoneCopy.signedInWith(phone), style: quiet),
        const SizedBox(height: Space.sm),
        Text(PhoneCopy.inviteStranger, style: quiet),
        const SizedBox(height: Space.xl),
        if (_error != null) ...[FormMessage(_error!), const SizedBox(height: Space.lg)],
        BusyButton(
          label: many ? PhoneCopy.acceptAll : PhoneCopy.accept,
          busyLabel: PhoneCopy.accepting,
          busy: _busy == _Busy.accepting,
          onPressed: _busy == _Busy.none ? _accept : null,
        ),
        const SizedBox(height: Space.sm),
        BusyButton(
          label: PhoneCopy.notNow,
          busyLabel: PhoneCopy.signingOut,
          busy: _busy == _Busy.signingOut,
          outlined: true,
          onPressed: _busy == _Busy.none ? _notNow : null,
        ),
      ],
    );
  }
}
