import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../app/theme/tokens.dart';
import '../../core/api/api_error.dart';
import '../../core/auth/app_gate.dart';
import 'auth_widgets.dart';
import 'phone_copy.dart';

/// Signed in by mobile number, and only a supervisor can help now: what happened, what to ask for,
/// "Check again" (the sign-in stands, so it costs no new code), and a way to another number.
class PhoneWaitScreen extends ConsumerStatefulWidget {
  const PhoneWaitScreen({super.key, required this.title, required this.body, required this.phone});

  final String title;
  final String body;

  /// The number they signed in with, E.164; null when [body] says it.
  final String? phone;

  @override
  ConsumerState<PhoneWaitScreen> createState() => _PhoneWaitScreenState();
}

enum _Busy { none, checking, signingOut }

class _PhoneWaitScreenState extends ConsumerState<PhoneWaitScreen> {
  _Busy _busy = _Busy.none;
  String? _message;

  AppGateNotifier get _gate => ref.read(appGateProvider.notifier);

  Future<void> _checkAgain() async {
    setState(() {
      _busy = _Busy.checking;
      _message = null;
    });
    final before = ref.read(appGateProvider);
    String? message;
    try {
      await _gate.checkAgain();
      // The answer moved the gate, and the router has already left this screen.
      if (!mounted) return;
      if (ref.read(appGateProvider) == before) message = PhoneCopy.noChange;
    } on ApiError catch (e) {
      message = e.userMessage;
    }
    if (mounted) {
      setState(() {
        _busy = _Busy.none;
        _message = message;
      });
    }
  }

  Future<void> _signOut() async {
    setState(() => _busy = _Busy.signingOut);
    await _gate.signOut();
  }

  @override
  Widget build(BuildContext context) {
    final body = Theme.of(context).textTheme.bodyMedium!.copyWith(color: context.tokens.textSecondary);
    final phone = widget.phone;
    return AuthLayout(
      title: widget.title,
      children: [
        Text(widget.body, style: body),
        if (phone != null) ...[
          const SizedBox(height: Space.md),
          Text(PhoneCopy.signedInWith(phone), style: body),
        ],
        const SizedBox(height: Space.xl),
        if (_message != null) ...[FormMessage(_message!), const SizedBox(height: Space.lg)],
        BusyButton(
          label: PhoneCopy.checkAgain,
          busyLabel: PhoneCopy.checking,
          busy: _busy == _Busy.checking,
          onPressed: _busy == _Busy.none ? _checkAgain : null,
        ),
        const SizedBox(height: Space.sm),
        BusyButton(
          label: PhoneCopy.otherNumber,
          busyLabel: PhoneCopy.signingOut,
          busy: _busy == _Busy.signingOut,
          outlined: true,
          onPressed: _busy == _Busy.none ? _signOut : null,
        ),
      ],
    );
  }
}

/// `403 invite_expired` (docs/mobile-number-sign-in.md MN6).
class InviteExpiredScreen extends ConsumerWidget {
  const InviteExpiredScreen({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final gate = ref.watch(appGateProvider);
    return PhoneWaitScreen(
      title: PhoneCopy.expiredTitle,
      body: PhoneCopy.expiredBody,
      phone: gate is GateInviteExpired ? gate.phone : null,
    );
  }
}

/// `access_paused`: every seat is paused (MN12).
class AccessPausedScreen extends ConsumerWidget {
  const AccessPausedScreen({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final gate = ref.watch(appGateProvider);
    return PhoneWaitScreen(
      title: PhoneCopy.pausedTitle,
      body: PhoneCopy.pausedBody,
      phone: gate is GateAccessPaused ? gate.phone : null,
    );
  }
}
