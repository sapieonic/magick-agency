import 'dart:async';

import 'package:agency_wire/agency_wire.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../app/providers.dart';
import '../api/api_error.dart';
import '../telemetry/log.dart';
import 'session_api.dart';

/// The last `GET /client-config` read, or null before one answered. The app gate reads it at
/// start-up for the version check.
class ClientConfigNotifier extends Notifier<ClientConfig?> {
  Future<ClientConfig>? _reading;

  @override
  ClientConfig? build() => null;

  /// Reads it, once for callers that ask together. Throws [ApiError].
  Future<ClientConfig> read() => _reading ??= _read().whenComplete(() => _reading = null);

  Future<ClientConfig> _read() async {
    final config = await ref.read(sessionApiProvider).clientConfig();
    if (ref.mounted) state = config;
    return config;
  }
}

final clientConfigProvider = NotifierProvider<ClientConfigNotifier, ClientConfig?>(ClientConfigNotifier.new);

/// Whether this app offers signing in with a mobile number (docs/mobile-number-sign-in.md MN9).
@immutable
class PhoneSignInOffer {
  const PhoneSignInOffer({this.config, this.unreachable = false});

  /// Null until the server has answered.
  final PhoneSignInConfig? config;

  /// The server could not be asked yet; the app keeps asking.
  final bool unreachable;

  bool get offered => config?.offered ?? false;

  @override
  bool operator ==(Object other) =>
      other is PhoneSignInOffer && other.config == config && other.unreachable == unreachable;
  @override
  int get hashCode => Object.hash(config, unreachable);
}

/// Watched by the screens that offer it; never offered by a build that cannot do it
/// ([Env.canPhoneSignIn]). Start-up goes on without the config when the network is
/// slow; an agent whose only sign-in is their number would then see no way in, so while a screen
/// watches this it asks again until it is answered.
class PhoneSignInOfferNotifier extends Notifier<PhoneSignInOffer> {
  static final _log = Log('client-config');

  Timer? _timer;
  int _failures = 0;

  @override
  PhoneSignInOffer build() {
    ref.onDispose(() => _timer?.cancel());
    if (!ref.watch(envProvider).canPhoneSignIn) return const PhoneSignInOffer(config: PhoneSignInConfig.off);
    final config = ref.watch(clientConfigProvider);
    if (config != null) return PhoneSignInOffer(config: config.phoneSignIn);
    unawaited(Future.microtask(_ask));
    return const PhoneSignInOffer();
  }

  Future<void> _ask() async {
    if (!ref.mounted) return;
    try {
      await ref.read(clientConfigProvider.notifier).read();
    } on ApiError catch (e) {
      if (!ref.mounted) return;
      final delay = Duration(seconds: [3, 6, 12, 30][_failures.clamp(0, 3)]);
      _failures++;
      _log.warn('Client config unavailable; asking again', {'in_s': delay.inSeconds, 'error': e.toString()});
      state = const PhoneSignInOffer(unreachable: true);
      _timer = Timer(delay, _ask);
    }
  }
}

final phoneSignInOfferProvider =
    NotifierProvider.autoDispose<PhoneSignInOfferNotifier, PhoneSignInOffer>(PhoneSignInOfferNotifier.new);
