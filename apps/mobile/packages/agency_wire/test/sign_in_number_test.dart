// The mobile number a person signs in with, held to the ONE table the domain's rule runs too
// (packages/contracts/fixtures/agent/sign-in-numbers.json, packages/domain/test/unit/sign-in-number.test.ts).
// A case added to the table runs here with no change to this file.

import 'package:agency_wire/agency_wire.dart';
import 'package:test/test.dart';

import 'support/fixtures.dart';

void main() {
  final table = loadFixtureFile('sign-in-numbers.json');
  final cases = (table['cases']! as List<Object?>).cast<Map<String, Object?>>();

  test('the refusals and their words are the table\'s', () {
    expect({for (final e in SignInNumberError.values) e.code: e.message}, table['messages']);
  });

  test('the table has a case for every refusal', () {
    expect({for (final c in cases) ?c['error']}, {for (final e in SignInNumberError.values) e.code});
  });

  group('every case of the table', () {
    for (final (i, c) in cases.indexed) {
      final raw = c['raw']! as String;
      final picked = c['picked']! as String;
      final allowed = (c['allowed']! as List<Object?>).cast<String>();
      test('#$i "$raw" (picked $picked, allowed $allowed)', () {
        final result = parseSignInNumber(raw, picked, allowed);
        if (c['error'] case final Object error) {
          expect((result as SignInNumberRefused).error.code, error);
        } else {
          expect(result, SignInNumberOk(e164: c['e164']! as String, formatted: c['formatted']! as String));
          expect(formatSignInNumber(c['e164']! as String), c['formatted']);
        }
      });
    }
  });

  test('the picker keeps the server\'s order and names a code it does not list by itself', () {
    expect(signInCountries(['971', '91', '27']).map((c) => c.name), ['United Arab Emirates', 'India', '+27']);
  });

  group('naming a person (MN7)', () {
    const phone = '+919876544821';
    test('the name, then the email address, then the number\'s ending', () {
      expect(personLabel(displayName: ' Ravi ', email: 'r@example.in', phoneE164: phone), 'Ravi');
      expect(personLabel(displayName: '  ', email: 'r@example.in', phoneE164: phone), 'r@example.in');
      expect(personLabel(phoneE164: phone), 'Mobile ending 4821');
      expect(personLabel(), isNull);
    });

    test('how they sign in, in full', () {
      expect(personSignIn(email: 'r@example.in', phoneE164: phone), 'r@example.in');
      expect(personSignIn(phoneE164: phone), '+91 98765 44821');
      expect(personSignIn(), isNull);
      expect(signInNumberLast4(phone), '4821');
    });
  });
}
