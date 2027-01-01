import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../app/routes.dart';
import '../../app/theme/tokens.dart';
import '../../core/auth/app_gate.dart';
import '../../core/session/client_config.dart';
import '../../ui/primitives.dart';
import 'auth_widgets.dart';
import 'phone_copy.dart';
import 'phone_steps.dart';

/// Signing in with a mobile number and no link (docs/mobile-number-sign-in.md §1). What the server
/// answers moves the gate: in, an invitation to accept, expired, paused, or not known.
class PhoneSignInScreen extends ConsumerStatefulWidget {
  const PhoneSignInScreen({super.key});

  @override
  ConsumerState<PhoneSignInScreen> createState() => _PhoneSignInScreenState();
}

class _PhoneSignInScreenState extends ConsumerState<PhoneSignInScreen> {
  /// Why they were signed out and brought here. Read once: what goes wrong from here on is said
  /// beside its field.
  late String? _notice = switch (ref.read(appGateProvider)) {
    GateSignedOut(:final notice, opensPhoneSignIn: true) => notice,
    _ => null,
  };

  @override
  Widget build(BuildContext context) => AuthLayout(
        title: PhoneCopy.title,
        children: [
          if (_notice case final notice?) ...[FormMessage(notice, tone: Tone.warn), const SizedBox(height: Space.lg)],
          PhoneOfferGuard(
            builder: (callingCodes) => PhoneSteps(
              callingCodes: callingCodes,
              autofocus: true,
              onProof: (proof) async {
                await ref.read(appGateProvider.notifier).signInWithPhone(proof);
                if (!mounted) return null;
                setState(() => _notice = null);
                final gate = ref.read(appGateProvider);
                return gate is GateSignedOut ? gate.notice ?? 'That did not work. Try again.' : null;
              },
            ),
          ),
          const SizedBox(height: Space.md),
          TextButton(onPressed: () => context.go(Routes.signIn), child: const Text(PhoneCopy.backToSignIn)),
        ],
      );
}

/// Shows [builder] once the server has said that a mobile number can sign in, and to where a code
/// may be sent; until then, that it is being asked, or that it cannot (MN9).
class PhoneOfferGuard extends ConsumerWidget {
  const PhoneOfferGuard({super.key, required this.builder});
  final Widget Function(List<String> callingCodes) builder;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final offer = ref.watch(phoneSignInOfferProvider);
    final config = offer.config;
    if (config != null && config.offered) return builder(config.callingCodes);
    if (config != null) return const FormMessage(PhoneCopy.notAvailable, tone: Tone.warn);
    if (offer.unreachable) return const FormMessage(PhoneCopy.offerUnreachable, tone: Tone.warn);
    return const Center(child: CircularProgressIndicator(semanticsLabel: PhoneCopy.checkingOffer));
  }
}
