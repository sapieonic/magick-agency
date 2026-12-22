import 'dart:async';

import 'package:agency_wire/agency_wire.dart';
import 'package:clock/clock.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../app/theme/tokens.dart';
import '../../core/api/api_error.dart';
import '../../core/auth/auth_copy.dart';
import '../../core/auth/auth_providers.dart';
import '../../core/auth/auth_service.dart';
import '../../core/session/session_store.dart';
import 'auth_widgets.dart';
import 'phone_copy.dart';

/// The two steps of proving a mobile number, the number and then the code, on the sign-in screen
/// and on an invitation to a number (docs/mobile-number-sign-in.md). It ends in [onProof].
///
/// The code survives the app being stopped while the agent reads the SMS
/// ([SessionStore.readPhoneCode]): the widget opens on the code step again.
class PhoneSteps extends ConsumerStatefulWidget {
  const PhoneSteps({
    super.key,
    required this.callingCodes,
    required this.onProof,
    this.invitedLast4,
    this.autofocus = false,
    this.submitLabel = PhoneCopy.signIn,
    this.submitBusyLabel = PhoneCopy.signingIn,
  });

  /// The countries a code may be sent to; the first is the default.
  final List<String> callingCodes;

  /// Uses the proof. Throws [AuthFailure] when the code is refused, which keeps the code step.
  /// Null when the sign-in moved on; else why the agent must begin again with a number, the proof
  /// being used up.
  final Future<String?> Function(PhoneProof proof) onProof;

  /// The invited number's ending: another number is stopped before a code is sent (MN5).
  final String? invitedLast4;

  final bool autofocus;
  final String submitLabel;
  final String submitBusyLabel;

  /// How long until "Send again" can be used.
  static const resendAfter = Duration(seconds: 30);

  /// How long to wait for word of a code before saying so. A late one is still taken.
  static const slowAfter = Duration(seconds: 60);

  @override
  ConsumerState<PhoneSteps> createState() => _PhoneStepsState();
}

enum _Busy { none, sending, verifying }

/// A code on its way to [e164].
typedef _Sent = ({String e164, PhoneCode code, DateTime at});

class _PhoneStepsState extends ConsumerState<PhoneSteps> {
  final _number = TextEditingController();
  final _code = TextEditingController();
  final _numberFocus = FocusNode();
  final _codeFocus = FocusNode();

  late String _callingCode = widget.callingCodes.first;
  bool _restoring = true;
  _Busy _busy = _Busy.none;

  /// Set on the code step.
  _Sent? _sent;
  String? _error;
  bool _resent = false;

  /// The code is no longer any use: "Send again" does not wait.
  bool _expired = false;

  StreamSubscription<PhoneAuthEvent>? _verifying;
  Timer? _slow;
  Timer? _countdown;

  SessionStore get _store => ref.read(sessionStoreProvider);

  @override
  void initState() {
    super.initState();
    unawaited(_restore());
  }

  @override
  void dispose() {
    unawaited(_verifying?.cancel());
    _slow?.cancel();
    _countdown?.cancel();
    _number.dispose();
    _code.dispose();
    _numberFocus.dispose();
    _codeFocus.dispose();
    super.dispose();
  }

  Future<void> _restore() async {
    final pending = await _store.readPhoneCode();
    if (!mounted) return;
    setState(() => _restoring = false);
    if (pending == null || _endsWrong(pending.e164)) {
      if (widget.autofocus) _focusNext(_numberFocus);
      return;
    }
    _number.text = pending.e164;
    _showCodeStep((e164: pending.e164, code: PhoneCode(verificationId: pending.verificationId), at: pending.sentAt));
  }

  bool _endsWrong(String e164) => widget.invitedLast4 != null && signInNumberLast4(e164) != widget.invitedLast4;

  /// After the frame that shows the field.
  void _focusNext(FocusNode node) => WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted) node.requestFocus();
      });

  // ─── The number ───────────────────────────────────────────────────────────

  void _submitNumber() {
    if (_busy != _Busy.none) return;
    switch (parseSignInNumber(_number.text, _callingCode, widget.callingCodes)) {
      case SignInNumberRefused(:final error):
        _failNumber(error.message);
      case SignInNumberOk(:final e164) when _endsWrong(e164):
        _failNumber(PhoneCopy.otherEnding(widget.invitedLast4!));
      case SignInNumberOk(:final e164):
        _send(e164);
    }
  }

  void _failNumber(String message) {
    setState(() => _error = message);
    _numberFocus.requestFocus();
  }

  void _send(String e164, {int? resendToken}) {
    unawaited(_verifying?.cancel());
    setState(() {
      _busy = _Busy.sending;
      _error = null;
      _resent = false;
    });
    _slow?.cancel();
    _slow = Timer(PhoneSteps.slowAfter, () {
      if (_busy == _Busy.sending) _stop(PhoneCopy.slow);
    });
    _verifying = ref.read(authServiceProvider).verifyPhone(e164, resendToken: resendToken).listen(
          (event) => switch (event) {
            PhoneCodeSentEvent(:final code) => _onCodeSent(e164, code),
            PhoneVerifiedEvent(:final proof, :final smsCode) => _onVerified(proof, smsCode),
          },
          onError: (Object e) {
            _slow?.cancel();
            _stop(_messageFor(e, AuthAction.phoneSend));
          },
        );
  }

  void _onCodeSent(String e164, PhoneCode code) {
    _slow?.cancel();
    final sent = (e164: e164, code: code, at: clock.now());
    unawaited(_store.writePhoneCode(
      PendingPhoneCode(e164: e164, verificationId: code.verificationId, sentAt: sent.at),
    ));
    _showCodeStep(sent, resent: _sent != null);
  }

  void _showCodeStep(_Sent sent, {bool resent = false}) {
    setState(() {
      _sent = sent;
      _resent = resent;
      _expired = false;
      _error = null;
      if (_busy == _Busy.sending) _busy = _Busy.none;
      _code.clear();
    });
    _countdown?.cancel();
    _countdown = Timer.periodic(const Duration(seconds: 1), (timer) {
      if (_resendIn == 0) timer.cancel();
      setState(() {});
    });
    _focusNext(_codeFocus);
  }

  /// The phone read the SMS, or needed none: nothing to type.
  void _onVerified(PhoneProof proof, String? smsCode) {
    _slow?.cancel();
    if (_busy == _Busy.verifying) return;
    if (smsCode != null) _code.text = smsCode;
    unawaited(_use(proof));
  }

  // ─── The code ─────────────────────────────────────────────────────────────

  /// By the clock, not by counting: the app may have been in the background.
  int get _resendIn {
    final sent = _sent;
    if (sent == null || _expired) return 0;
    final left = PhoneSteps.resendAfter - clock.now().difference(sent.at);
    return left.isNegative ? 0 : (left.inMilliseconds / 1000).ceil();
  }

  void _submitCode() {
    final sent = _sent;
    if (sent == null || _busy != _Busy.none) return;
    if (_code.text.length < 6) {
      setState(() => _error = PhoneCopy.codeMissing);
      _codeFocus.requestFocus();
      return;
    }
    unawaited(_use(TypedCodeProof(verificationId: sent.code.verificationId, smsCode: _code.text)));
  }

  Future<void> _use(PhoneProof proof) async {
    setState(() {
      _busy = _Busy.verifying;
      _error = null;
      _resent = false;
    });
    try {
      final again = await widget.onProof(proof);
      if (again != null && mounted) _backToNumber(message: again);
    } catch (e) {
      if (!mounted) return;
      _expired = e is AuthFailure && phoneCodeExpired(e);
      // A code that still works is kept: the agent only taps the button again.
      if (e is! AuthFailure || phoneCodeRefused(e)) _code.clear();
      _stop(_messageFor(e, AuthAction.phoneCode));
      if (_sent != null) _codeFocus.requestFocus();
    }
  }

  void _stop(String message) => setState(() {
        _busy = _Busy.none;
        _error = message;
      });

  /// "Change", back, or a proof that was no use: this code is given up.
  void _backToNumber({String? message}) {
    unawaited(_verifying?.cancel());
    unawaited(_store.clearPhoneCode());
    _slow?.cancel();
    _countdown?.cancel();
    setState(() {
      _sent = null;
      _busy = _Busy.none;
      _error = message;
      _code.clear();
    });
    _focusNext(_numberFocus);
  }

  static String _messageFor(Object e, AuthAction action) => switch (e) {
        AuthFailure() => authErrorMessage(e, action: action),
        ApiError() => e.userMessage,
        _ => 'That did not work. Try again.',
      };

  Future<void> _pickCountry() async {
    final picked = await showModalBottomSheet<String>(
      context: context,
      showDragHandle: true,
      builder: (context) => SafeArea(
        child: ListView(
          shrinkWrap: true,
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(Space.lg, 0, Space.lg, Space.sm),
              child: Text(PhoneCopy.pickCountry, style: Theme.of(context).textTheme.titleMedium),
            ),
            for (final c in signInCountries(widget.callingCodes))
              ListTile(
                key: Key('phone-country-${c.callingCode}'),
                title: Text(c.name),
                trailing: c.unlisted ? null : Text('+${c.callingCode}'),
                selected: c.callingCode == _callingCode,
                onTap: () => Navigator.of(context).pop(c.callingCode),
              ),
          ],
        ),
      ),
    );
    if (picked == null || !mounted) return;
    setState(() {
      _callingCode = picked;
      _error = null;
    });
    _focusNext(_numberFocus);
  }

  @override
  Widget build(BuildContext context) {
    if (_restoring) return const SizedBox(height: 52, child: Center(child: CircularProgressIndicator()));
    final sent = _sent;
    return sent == null ? _buildNumber(context) : _buildCode(context, sent);
  }

  /// The field's decoration. What stands under the field keeps room for two lines, so that the
  /// button below does not move when an error appears, and is read out when it changes.
  InputDecoration _decoration({required String label, required String helper, String? prefix}) {
    final style = Theme.of(context).textTheme.bodySmall!;
    final twoLines = MediaQuery.textScalerOf(context).scale(style.fontSize!) * style.height! * 2;
    Widget under(String text, TextStyle style) => Semantics(
          liveRegion: true,
          child: ConstrainedBox(
            constraints: BoxConstraints(minHeight: twoLines),
            child: Text(text, style: style),
          ),
        );
    final error = _error;
    return InputDecoration(
      labelText: label,
      prefixText: prefix,
      helper: under(helper, style),
      error: error == null ? null : under(error, style.copyWith(color: context.tokens.danger)),
    );
  }

  Widget _buildNumber(BuildContext context) {
    final country = platformDefaultSearchCountry(_callingCode);
    // A number written with its own country code needs none before it.
    final typed = _number.text.trimLeft();
    final prefix = typed.startsWith('+') || typed.startsWith('00') ? null : '+$_callingCode ';
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        if (widget.callingCodes.length > 1) ...[
          OutlinedButton(
            key: const Key('phone-country'),
            onPressed: _busy == _Busy.none ? _pickCountry : null,
            style: OutlinedButton.styleFrom(minimumSize: const Size.fromHeight(52)),
            child: Row(
              children: [
                Expanded(
                  child: Text('${PhoneCopy.countryLabel}: ${country.name}${country.unlisted ? '' : ' +$_callingCode'}'),
                ),
                const Icon(Icons.arrow_drop_down),
              ],
            ),
          ),
          const SizedBox(height: Space.md),
        ],
        TextField(
          key: const Key('phone-number'),
          controller: _number,
          focusNode: _numberFocus,
          keyboardType: TextInputType.phone,
          textInputAction: TextInputAction.done,
          autofillHints: const [AutofillHints.telephoneNumber],
          autocorrect: false,
          enableSuggestions: false,
          inputFormatters: [LengthLimitingTextInputFormatter(customerSearchValueMax)],
          decoration: _decoration(
            label: PhoneCopy.numberLabel,
            helper: PhoneCopy.numberHelper,
            prefix: prefix,
          ),
          onChanged: (_) => setState(() => _error = null),
          // Keeps the keyboard, so the button does not move under the thumb.
          onEditingComplete: _submitNumber,
        ),
        const SizedBox(height: Space.md),
        BusyButton(
          label: PhoneCopy.sendCode,
          busyLabel: _busy == _Busy.verifying ? widget.submitBusyLabel : PhoneCopy.sending,
          busy: _busy != _Busy.none,
          onPressed: _submitNumber,
        ),
      ],
    );
  }

  Widget _buildCode(BuildContext context, _Sent sent) {
    final text = Theme.of(context).textTheme;
    final wait = _resendIn;
    final verifying = _busy == _Busy.verifying;
    return PopScope(
      canPop: false,
      onPopInvokedWithResult: (didPop, _) {
        if (!didPop && !verifying) _backToNumber();
      },
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Semantics(
            liveRegion: true,
            child: Text.rich(
              TextSpan(children: [
                const TextSpan(text: '${PhoneCopy.codeSentTo} '),
                TextSpan(
                  text: '${PhoneCopy.number(sent.e164)}.',
                  style: const TextStyle(fontWeight: FontWeight.w600),
                ),
              ]),
              style: text.bodyMedium,
            ),
          ),
          Align(
            alignment: Alignment.centerLeft,
            child: TextButton(
              onPressed: verifying ? null : _backToNumber,
              style: TextButton.styleFrom(padding: EdgeInsets.zero),
              child: const Text(PhoneCopy.change, semanticsLabel: 'Change the number'),
            ),
          ),
          const SizedBox(height: Space.xs),
          TextField(
            key: const Key('phone-code'),
            controller: _code,
            focusNode: _codeFocus,
            keyboardType: TextInputType.number,
            textInputAction: TextInputAction.done,
            autofillHints: const [AutofillHints.oneTimeCode],
            inputFormatters: [FilteringTextInputFormatter.digitsOnly, LengthLimitingTextInputFormatter(6)],
            style: text.headlineSmall!.copyWith(letterSpacing: 6),
            decoration: _decoration(
              label: PhoneCopy.codeLabel,
              helper: _resent ? PhoneCopy.newCodeSent : '',
            ),
            onChanged: (code) {
              if (_error != null) setState(() => _error = null);
              if (code.length == 6) _submitCode();
            },
            onEditingComplete: _submitCode,
          ),
          const SizedBox(height: Space.md),
          BusyButton(
            label: widget.submitLabel,
            busyLabel: widget.submitBusyLabel,
            busy: verifying,
            onPressed: _busy == _Busy.none ? _submitCode : null,
          ),
          const SizedBox(height: Space.sm),
          BusyButton(
            label: wait > 0 ? PhoneCopy.sendAgainIn(wait) : PhoneCopy.sendAgain,
            busyLabel: PhoneCopy.sending,
            busy: _busy == _Busy.sending,
            outlined: true,
            onPressed: wait > 0 || verifying ? null : () => _send(sent.e164, resendToken: sent.code.resendToken),
          ),
        ],
      ),
    );
  }
}
