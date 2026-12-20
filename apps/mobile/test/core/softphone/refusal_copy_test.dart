import 'package:agency_wire/agency_wire.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:magick_agency_agent/core/api/api_error.dart';
import 'package:magick_agency_agent/core/softphone/refusal_copy.dart';

/// The console's refusal-copy table (`softphoneFields.test.ts` "refusal copy"),
/// with the app's ways out where the console names a page.
void main() {
  ErrorBody body(String code, [String message = 'The server’s words']) =>
      ErrorBody.fromJson({'error': 'Conflict', 'code': code, 'message': message});

  test('has a sentence for every soft-phone code', () {
    for (final code in SoftphoneErrorCode.values) {
      if (code == SoftphoneErrorCode.unknown) continue;
      expect(softphoneRefusalCopy[code], matches(RegExp(r'\S')), reason: code.wire);
    }
  });

  test('gives the refusals an agent can hit by mistake a next step, not just a fact', () {
    expect(softphoneRefusalCopy[SoftphoneErrorCode.wrongSessionKind], contains('Close the soft phone, then join the campaign'));
    expect(softphoneRefusalCopy[SoftphoneErrorCode.fieldsInvalid], contains('marked in Call details'));
  });

  test('SEC1, SEC3: a DNC number an agent may not call says who must place it, and is not the override prompt', () {
    expect(refusalCopy(body('dnc_override_not_allowed')), contains('Only a supervisor can call this number'));
    expect(refusalCopy(body('dnc_override_limit_reached')), contains('Ask your supervisor to place this call'));
  });

  test('SEC3: the override cap names its own numbers when they read, as the console does', () {
    final limit = ErrorBody.fromJson({
      'error': 'Too Many Requests',
      'code': 'dnc_override_limit_reached',
      'message': 'The server’s words',
      'limit': 5,
      'window_hours': 24,
    });
    expect(
      refusalCopy(limit),
      'You have called 5 numbers on the Do Not Call list in the last 24 hours, the most allowed. '
      'Ask your supervisor to place this call.',
    );
    expect(refusalCopy(ErrorBody.fromJson({...limit.raw, 'limit': 1})), startsWith('You have called 1 number on'));
  });

  test('SEC7: a number another call is on says so and when to try again', () {
    expect(refusalCopy(body('customer_being_called')), 'This customer is being called right now. Try again when that call ends.');
  });

  test('contact assignment: a strict campaign’s contact of another agent, in the console’s words', () {
    expect(refusalCopy(body('contact_assigned_elsewhere')), 'This number belongs to another agent on this campaign.');
  });

  test('never sends an agent to a page the app does not have', () {
    for (final text in softphoneRefusalCopy.values) {
      expect(text, isNot(contains('Reload the page')));
      expect(text, isNot(contains('browser')));
    }
  });

  test('a status change the server did not take is not a call that was not placed', () {
    final refusal = body('dial_failed');
    expect(refusalCopy(refusal), contains('call couldn’t be placed'));
    expect(
      refusalCopy(refusal, context: SoftphoneRefusalContext.status),
      'Couldn’t change your status just now; nothing changed. Try again.',
    );
    expect(refusalCopy(refusal, context: SoftphoneRefusalContext.status), isNot(matches(RegExp('call|dialled', caseSensitive: false))));
    // Codes the status context does not reword keep their one sentence.
    expect(
      refusalCopy(body('session_not_found'), context: SoftphoneRefusalContext.status),
      softphoneRefusalCopy[SoftphoneErrorCode.sessionNotFound],
    );
  });

  test('a promise refusal (PT8, PT13) names its rule in the console’s words, not the generic line', () {
    ErrorBody invalid(String reason) => ErrorBody.fromJson(
          {'error': 'Bad Request', 'code': 'disposition_invalid', 'message': 'The server’s words', 'reason': reason},
        );
    expect(refusalCopy(invalid('promise_required')), 'Choose the pay date.');
    expect(refusalCopy(invalid('invalid_promise_date')), 'That pay date cannot be used. Choose a date from today up to 30 days ahead.');
    expect(refusalCopy(invalid('invalid_promise_amount')), 'Write the amount in numbers only, like 12500.');
    expect(refusalCopy(invalid('promise_not_expected')), contains('does not take a pay date'));
    expect(
      refusalCopy(invalid('promise_needs_contact')),
      'A pay date cannot be saved on this call: this number is not a customer on the list. '
      'Choose another, and write the promise in the note.',
    );
    // Any other rule keeps the outcome's own line.
    expect(refusalCopy(invalid('note_required')), softphoneRefusalCopy[SoftphoneErrorCode.dispositionInvalid]);
  });

  test('a code this build does not know shows the server’s own sentence', () {
    expect(refusalCopy(body('boom'), context: SoftphoneRefusalContext.status), 'The server’s words');
    expect(refusalCopy(body('boom', '')), isNotEmpty);
  });

  group('softphoneErrorCopy', () {
    test('a soft-phone refusal reads through the table', () {
      const e = ApiHttpError(status: 409, code: 'outcome_pending', message: 'x', body: {'code': 'outcome_pending', 'message': 'x'}, requestId: null);
      expect(softphoneErrorCopy(e), softphoneRefusalCopy[SoftphoneErrorCode.outcomePending]);
    });

    test('anything else reads as the API layer words it', () {
      expect(softphoneErrorCopy(const ApiNetworkError('offline')), const ApiNetworkError('offline').userMessage);
      const plain = ApiHttpError(status: 400, code: 'validation_failed', message: 'Bad number.', body: {'message': 'Bad number.'}, requestId: null);
      expect(softphoneErrorCopy(plain), 'Bad number.');
      expect(softphoneErrorCopy(StateError('x')), isNotEmpty);
    });
  });
}
