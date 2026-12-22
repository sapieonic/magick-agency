/// The mobile number a person signs in with (docs/mobile-number-sign-in.md): the typed number as
/// the one E.164 number a code is sent to, or a refusal that says what to do; and what to call a
/// person who may have no email address (MN7).
///
/// A hand-written port of `packages/domain/src/sign-in-number.ts`, held to the same table,
/// `packages/contracts/fixtures/agent/sign-in-numbers.json` (`test/sign_in_number_test.dart`).
library;

import 'package:meta/meta.dart';

import 'customer_search_number.dart';
import 'enums.dart';
import 'fact_rules.dart' show indianMobileDigits;

/// Why a typed number cannot be signed in with. Original: `SignInNumberError`.
enum SignInNumberError {
  empty('empty', 'Enter a mobile number.'),
  tooShort('too_short', 'This number is too short. Enter the full mobile number.'),
  invalid('invalid', 'This is not a valid mobile number. Check it and try again.'),
  notMobile('not_mobile', 'This looks like a landline. Enter a mobile number that can receive an SMS.'),
  countryNotAllowed(
    'country_not_allowed',
    'We cannot send a code to this country. Use a number from a listed country.',
  );

  const SignInNumberError(this.code, this.message);

  final String code;
  final String message;
}

/// What [parseSignInNumber] answers. Original: `SignInNumberResult`.
@immutable
sealed class SignInNumberResult {
  const SignInNumberResult();
}

/// The number to send a code to.
@immutable
final class SignInNumberOk extends SignInNumberResult {
  const SignInNumberOk({required this.e164, required this.formatted});

  /// E.164 (`+919876543210`), written as Firebase writes it (MN4).
  final String e164;

  /// For display: `+91 98765 43210`.
  final String formatted;

  @override
  bool operator ==(Object other) => other is SignInNumberOk && other.e164 == e164 && other.formatted == formatted;

  @override
  int get hashCode => Object.hash(e164, formatted);
}

/// The number cannot be used; [SignInNumberError.message] says what to do.
@immutable
final class SignInNumberRefused extends SignInNumberResult {
  const SignInNumberRefused(this.error);

  final SignInNumberError error;

  @override
  bool operator ==(Object other) => other is SignInNumberRefused && other.error == error;

  @override
  int get hashCode => error.hashCode;
}

final _e164 = RegExp(r'^\+[1-9]\d{6,14}$');

/// The countries a picker offers, in the server's order: `phone_sign_in.calling_codes` (MN9).
List<SearchCountry> signInCountries(List<String> callingCodes) => [
  for (final code in callingCodes) platformDefaultSearchCountry(code),
];

/// The typed number, with the country picked beside it, as one E.164 number or a refusal.
///
/// [pickedCallingCode] is the picker's calling code (a number typed with `+` or `00` names its
/// own); [callingCodes] are the ones a code may be sent to.
SignInNumberResult parseSignInNumber(String raw, String pickedCallingCode, List<String> callingCodes) {
  switch (parseSearchNumber(raw, platformDefaultSearchCountry(pickedCallingCode))) {
    case SearchNumberRefused(:final code):
      return SignInNumberRefused(switch (code) {
        CustomerSearchNumberError.empty => SignInNumberError.empty,
        CustomerSearchNumberError.tooShort => SignInNumberError.tooShort,
        _ => SignInNumberError.invalid,
      });
    case SearchNumberOk(:final e164, :final formatted):
      if (!_e164.hasMatch(e164)) return const SignInNumberRefused(SignInNumberError.invalid);
      if (!callingCodes.any((code) => code.isNotEmpty && e164.startsWith('+$code'))) {
        return const SignInNumberRefused(SignInNumberError.countryNotAllowed);
      }
      if (e164.startsWith('+91') && indianMobileDigits(e164.substring(1)) == null) {
        return const SignInNumberRefused(SignInNumberError.notMobile);
      }
      return SignInNumberOk(e164: e164, formatted: formatted);
  }
}

/// `+91 98765 43210`: a sign-in number for a person to read.
String formatSignInNumber(String e164) => formatSearchNumber(e164);

/// The last four digits: all that a join link, a log line or an audit row shows of a number (MN11).
String signInNumberLast4(String e164) => e164.length <= 4 ? e164 : e164.substring(e164.length - 4);

/// What to call a person: their name, else their email address, else `Mobile ending 4821` (MN7),
/// else null.
String? personLabel({String? displayName, String? email, String? phoneE164}) {
  final name = displayName?.trim() ?? '';
  if (name.isNotEmpty) return name;
  final address = email?.trim() ?? '';
  if (address.isNotEmpty) return address;
  return phoneE164 == null || phoneE164.isEmpty ? null : 'Mobile ending ${signInNumberLast4(phoneE164)}';
}

/// How a person signs in, in full, for themselves: their email address or their number.
String? personSignIn({String? email, String? phoneE164}) {
  final address = email?.trim() ?? '';
  if (address.isNotEmpty) return address;
  return phoneE164 == null || phoneE164.isEmpty ? null : formatSignInNumber(phoneE164);
}
