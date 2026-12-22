import 'package:agency_wire/agency_wire.dart' show SessionEndedCode, TenantAccessErrorCode;
import 'package:flutter/foundation.dart';

/// Everything an API call can fail with. Callers switch on the subtype:
///
/// * [ApiHttpError]: the server answered with a 4xx/5xx; carries the
///   machine `code` (e.g. `session_on_other_campaign`, `not_staffed`) when the
///   body had one, and the whole decoded body for refusals that carry fields.
/// * [ApiNetworkError]: no answer (offline, DNS, TLS, timeout). Safe to retry
///   for idempotent reads; for writes the caller decides.
/// * [ApiUnauthorized]: 401 after one forced token refresh. The session is
///   over; the app gate signs the agent out (after a live call ends).
sealed class ApiError implements Exception {
  const ApiError();

  /// What to show an agent. Server messages are written for people
  /// (and 5xx bodies are masked server-side), so they are shown as-is.
  String get userMessage;
}

@immutable
final class ApiHttpError extends ApiError {
  const ApiHttpError({
    required this.status,
    required this.code,
    required this.message,
    required this.body,
    required this.requestId,
  });

  final int status;

  /// The body's `code`, else null. Never the HTTP reason phrase.
  final String? code;
  final String message;

  /// The decoded JSON body (empty when it was not an object).
  final Map<String, Object?> body;

  /// `x-request-id` echoed by the server; quoted in support conversations.
  final String? requestId;

  bool get isConflict => status == 409;
  bool get isServerError => status >= 500;

  /// The write was refused because the organisation's account is on hold (423
  /// `tenant_read_only`, docs/tenant-access.md TA5). Its [message] is the
  /// server's sentence, and it is what the agent is shown ([userMessage]),
  /// never a screen's own words for another code.
  bool get isTenantReadOnly => status == 423 && code == TenantAccessErrorCode.tenantReadOnly.wire;

  @override
  String get userMessage {
    if (message.isNotEmpty) return message;
    if (isServerError) {
      return 'Something went wrong on our side. Try again'
          '${requestId == null ? '' : ' (ref ${requestId!.substring(0, requestId!.length.clamp(0, 8))})'}.';
    }
    return 'That didn\'t work. Try again.';
  }

  @override
  String toString() => 'ApiHttpError($status, $code, $message, request=$requestId)';
}

@immutable
final class ApiNetworkError extends ApiError {
  const ApiNetworkError(this.cause, {this.timedOut = false});

  final Object cause;
  final bool timedOut;

  @override
  String get userMessage => timedOut
      ? 'The server took too long to answer. Check your connection and try again.'
      : 'You\'re offline or the connection dropped. Check your connection and try again.';

  @override
  String toString() => 'ApiNetworkError(timedOut=$timedOut, $cause)';
}

@immutable
final class ApiUnauthorized extends ApiError {
  const ApiUnauthorized({this.code = SessionEndedCode.unknown});

  /// Why the server's session rules ended the sign-in (the 401's `code`,
  /// SEC21–SEC24); [SessionEndedCode.unknown] for any other 401, or none sent.
  /// It only chooses the words: every 401 signs out.
  final SessionEndedCode code;

  @override
  String get userMessage => switch (code) {
        SessionEndedCode.sessionRevoked => signedOutMessage,
        SessionEndedCode.phoneSignInRequired => usePhoneMessage,
        SessionEndedCode.emailSignInRequired => useEmailMessage,
        SessionEndedCode.sessionTooOld || SessionEndedCode.unknown => expiredMessage,
      };

  /// A sign-in that ran out (its age, a token that no longer verifies).
  static const expiredMessage = 'Your sign-in has expired. Please sign in again.';

  /// A sign-in the server ended on purpose (`session_revoked`): the console's words.
  static const signedOutMessage = 'You have been signed out. Please sign in again.';

  /// This person signs in one way only and used the other
  /// (docs/mobile-number-sign-in.md MN18): the console's words.
  static const usePhoneMessage = 'Please sign in with your mobile number.';
  static const useEmailMessage = 'Please sign in with your email address.';

  @override
  String toString() => 'ApiUnauthorized(${code.wire})';
}

/// The response decoded into something other than the expected shape. A
/// contract drift between server and app; logged loudly, shown generically.
@immutable
final class ApiDecodeError extends ApiError {
  const ApiDecodeError(this.path, this.cause);

  final String path;
  final Object cause;

  @override
  String get userMessage => 'The app couldn\'t read the server\'s answer. Update the app if an update is available.';

  @override
  String toString() => 'ApiDecodeError(${loggableApiPath(path)}, $cause)';
}

/// The server's sentence when [error] is a write refused because the
/// organisation's account is on hold ([ApiHttpError.isTenantReadOnly]), else
/// null. Screens that word refusals by code ask this first, so a hold is said
/// in the server's words, not as a refusal the agent could fix.
String? onHoldRefusal(Object? error) => error is ApiHttpError && error.isTenantReadOnly ? error.userMessage : null;

/// [path] as a log line may carry it. An invitation's token is a credential
/// (whoever holds it can claim the seat) and the diagnostics log is exported
/// to support, so `/invites/<token>…` keeps its shape and loses the token.
String loggableApiPath(String path) => path.replaceFirstMapped(_inviteToken, (m) => '${m[1]}<token>');

final _inviteToken = RegExp(r'^(/invites/)[^/?#]+');
