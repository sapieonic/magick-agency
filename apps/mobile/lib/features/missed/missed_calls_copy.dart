import 'package:agency_wire/agency_wire.dart';

import '../../core/api/api_error.dart';
import '../../core/softphone/call_labels.dart' show formatDialNumber, recentCallWhen;
import '../performance/logic/en_in_format.dart';

/// The Missed list's words, the console's own (`utils/inbound/missedCopy.ts`,
/// `inboundCopy.ts`, `components/agency/inbound/MissedCallsList.tsx`,
/// `pages/agency/MissedCallsPage.tsx`) in the agent's view: the app is
/// agent-only (M2), so nothing here names an assignee or reassigns. British
/// English. Tested directly (`missed_calls_copy_test.dart`).
abstract final class MissedCopy {
  static const title = 'Missed calls';

  /// The segment's label on My calls, and its short form beside two others.
  static const segment = 'Missed calls';
  static const segmentShort = 'Missed';

  /// The console agent page's subtitle.
  static const subtitle = 'Your customers who rang when nobody could answer. Call them back. Reaching them closes the '
      'row on its own; mark it handled only if you dealt with it another way.';

  /// The status tabs (the console's "To follow up" / "Handled").
  static const openTab = 'To follow up';
  static const handledTab = 'Handled';

  /// Whose rows (IQ49): the agent's own, or the account's nobody owns.
  static const mineTab = 'Mine';
  static const teamTab = 'Team';

  /// Above the Team view's rows.
  static const teamHint = 'Missed calls nobody owns yet: callers who weren’t matched to a customer, or withheld '
      'their number. Claim one to make it yours.';

  static const claim = 'Claim';
  static const claiming = 'Claiming…';
  static String claimLabel(InboundMissedCall call) => 'Claim the call from ${callerInSentence(call)}';
  static String claimedAnnouncement(InboundMissedCall call) =>
      'The call from ${callerInSentence(call)} is yours now. It’s on your list to follow up.';

  /// The console's words for a row someone else has (`inbound_missed_call_claimed`).
  static const claimTaken = 'Someone else has already taken this missed call.';
  static const claimHandled = 'This missed call has already been handled.';
  static const claimNotFound = 'This missed call is no longer here. Refresh the list.';

  /// A Claim that did not go through.
  static String claimRefusal(Object error) => switch (_code(error)) {
        InboundErrorCode.inboundMissedCallClaimed => claimTaken,
        InboundErrorCode.inboundMissedCallHandled => claimHandled,
        InboundErrorCode.inboundMissedCallNotFound => claimNotFound,
        _ => _fallback(error, 'We couldn’t claim this call. Try again in a moment.'),
      };

  /// The refusal says the row is no longer there to claim.
  static bool claimGone(Object error) => switch (_code(error)) {
        InboundErrorCode.inboundMissedCallClaimed ||
        InboundErrorCode.inboundMissedCallHandled ||
        InboundErrorCode.inboundMissedCallNotFound =>
          true,
        _ => false,
      };

  static const anyReason = 'Any reason';
  static const reasonFilter = 'Why it was missed';

  /// `agency_inbound_enabled` off with rows to read (the kill switch).
  static const inboundOff = 'Inbound calls are switched off for this account: callers hear the closed message and are '
      'still listed here. You can call them back and mark them handled.';

  /// Call back is not offered: the soft phone is not on for this agent.
  static const noSoftphone = 'Call back opens the soft phone, which isn’t on for this account. '
      'Call the customer another way, then mark the call handled.';

  static const withheld = 'Number withheld';
  static const withheldCallBack = 'The caller withheld their number.';
  static const dncBadge = 'DNC';
  static const dncHint = 'This number is on a Do Not Call list. The soft phone asks for a reason before calling it.';

  /// Under an open DNC row's Call back (IQ55): a missed call is not consent, so Call back
  /// keeps the soft phone's DNC check (SP1). "Why it has to go ahead" is the override
  /// prompt's own question (`describeDncRefusal`'s note label).
  static const dncCallBackNote = 'On Do Not Call: a missed call isn’t consent. Before the call goes through, '
      'you’ll be asked why it has to go ahead.';
  static const notMatched = 'Not matched';

  static const callBack = 'Call back';

  /// Call back's label for a screen reader: whom it calls (the contact's name
  /// first when the call matched one, IQ54), or why it is off (the withheld
  /// note under the row says the same on screen).
  static String callBackLabel(String caller, {String? name}) =>
      name == null ? 'Call back $caller' : 'Call back $name, $caller';
  static const callBackWithheldLabel = 'Call back (number withheld)';
  static const markHandled = 'Mark handled';
  static const marking = 'Marking…';
  static const reopen = 'Reopen';
  static const reopening = 'Reopening…';

  /// A voicemail: the app does not play it in this build (no audio player).
  static const voicemail = 'Left a voicemail';
  static const voicemailOnConsole = 'Listen on the web console';

  /// After Call back, while the soft phone is not open here yet (it waits
  /// five minutes: `callBackWaitsFor`).
  static const callBackWaits = 'Switch to the soft phone within 5 minutes and the number will be on the pad. '
      'Nothing is dialled until you press Call.';

  /// After Call back, with a call on the soft phone: the number waits for it.
  static const callBackAfterCall = 'The number goes on the pad once this call is finished. '
      'Nothing is dialled until you press Call.';

  /// After Call back, with the soft phone open on another device or in
  /// another account: nothing here can take the number, so none is kept.
  static const callBackElsewhere = 'Your soft phone is open on another device or in another account. '
      'Bring it to this phone, then press Call back again.';

  // ── On duty (IQ48) ──

  /// The station's quiet line while waiting and in wrap-up: the agent's own open rows, as the
  /// badge counts them ([badge] is `InboundMissedCountResponse.badge`: "3", or "100+" past the cap).
  static String toCallBack(String badge) => '$badge customer${badge == '1' ? '' : 's'} to call back';

  /// The line's screen-reader label: what it says, and what a tap does.
  static String toCallBackLabel(String badge) => '${toCallBack(badge)}. Opens your missed calls.';

  /// My calls' tooltip on duty on a campaign: only the Missed list opens there.
  static const onDutyTab = 'Missed calls. The rest of My calls opens when you take a break or leave the station.';

  static const close = 'Close';

  /// IQ50, IQ51: back from a pause, the agent's own Missed rows that arrived meanwhile.
  static String rangWhileAway(String badge, {bool phoneCall = false}) =>
      '$badge customer${badge == '1' ? '' : 's'} rang while you were ${phoneCall ? 'on your phone call' : 'away'}';
  static const seeMissedCalls = 'See missed calls';
  static const dismiss = 'Dismiss';

  /// After Call back on duty, with the switch to the soft phone queued behind the station's
  /// call or wrap-up (SP7): the number goes on the pad once it applies.
  static const callBackSwitchQueued = 'Switching to the soft phone after this call. The number goes on the pad then; '
      'nothing is dialled until you press Call.';

  /// After Call back on duty, with the switch refused: why, and that the number still waits.
  static String callBackSwitchRefused(String why) {
    final reason = why.trim();
    final sentence = reason.isEmpty || '.!?'.contains(reason[reason.length - 1]) ? reason : '$reason.';
    return [if (sentence.isNotEmpty) sentence, callBackWaits].join(' ');
  }

  static const loadFailed = 'We couldn’t load the missed calls.';
  static const moreFailed = 'We couldn’t load older missed calls.';
  static const loading = 'Loading your missed calls';

  /// The reason labels (`MISSED_REASON_LABELS`); a reason this build does not
  /// know reads as sent.
  static String reasonLabel(InboundMissedReason reason, String raw) => switch (reason) {
        InboundMissedReason.closed => 'Out of hours',
        InboundMissedReason.abandonedInQueue => 'Hung up while waiting',
        InboundMissedReason.overflow => 'Nobody free to answer',
        InboundMissedReason.overflowNoCapacity => 'All lines busy',
        InboundMissedReason.failed => 'Couldn’t be answered',
        InboundMissedReason.unknown => raw,
      };

  /// Why a call was missed: the reason's label, or for a closed call the cause
  /// when it was not the hours (`missedReasonLabel`). The Missed list's row,
  /// My calls' card and the customer history's entry all say it through this.
  static String reasonFor(InboundMissedReason reason, String reasonRaw, InboundClosedCause? closedCause) {
    if (reason == InboundMissedReason.closed) {
      switch (closedCause) {
        case InboundClosedCause.switchedOff:
          return 'Inbound switched off';
        case InboundClosedCause.noRoute:
          return 'Number not on a route';
        case InboundClosedCause.credentialInactive:
          return 'Phone line not active';
        case InboundClosedCause.accountOnHold:
          return 'Account on hold';
        case InboundClosedCause.hours || InboundClosedCause.unknown || null:
          break;
      }
    }
    return reasonLabel(reason, reasonRaw);
  }

  /// Why a row was missed ([reasonFor]).
  static String whyMissed(InboundMissedCall call) => reasonFor(call.reason, call.reasonRaw, call.closedCause);

  /// [reasonFor] in lower case, to sit after "Missed", with the wait when the
  /// caller queued and it is known: "nobody free to answer · waited 1:40",
  /// "hung up while waiting · 0:52" (which already says it was a wait).
  static String missedDetail({
    required InboundMissedReason reason,
    required String reasonRaw,
    required InboundClosedCause? closedCause,
    required bool queued,
    required int? waitSeconds,
  }) {
    final label = reasonFor(reason, reasonRaw, closedCause);
    final lower = label.isEmpty ? label : '${label[0].toLowerCase()}${label.substring(1)}';
    final waited = !queued || waitSeconds == null
        ? null
        : reason == InboundMissedReason.abandonedInQueue
            ? EnIn.talkTime(waitSeconds.toDouble())
            : 'waited ${EnIn.talkTime(waitSeconds.toDouble())}';
    return [lower, ?waited].join(' · ');
  }

  /// The matched contact's name (IQ54, `match_name`), shown above the number;
  /// null for an unmatched or withheld caller, or a contact with no name.
  static String? name(InboundMissedCall call) {
    final n = call.matchName?.trim();
    return call.isWithheld || n == null || n.isEmpty ? null : n;
  }

  /// The caller: their number laid out for reading, or "Number withheld".
  static String caller(InboundMissedCall call) => call.isWithheld ? withheld : formatDialNumber(call.fromE164);

  /// The caller in a sentence ("the call from …").
  static String callerInSentence(InboundMissedCall call) =>
      call.isWithheld ? 'a withheld number' : formatDialNumber(call.fromE164);

  /// "Rang +91 22 … · Support line".
  static String rang(InboundMissedCall call) =>
      ['Rang ${formatDialNumber(call.toE164)}', ?call.routeName].join(' · ');

  /// When the call came in: "Today, 09:05 am".
  static String when(InboundMissedCall call, DateTime now) => recentCallWhen(call.arrivedAt, now);

  /// Any instant in the list's words.
  static String whenAt(DateTime at, DateTime now) => recentCallWhen(at, now);

  /// "Callback booked for Today, 10:00 am", when the call booked one.
  static String? callbackBooked(InboundMissedCall call, DateTime now) {
    final due = call.callbackDueAt;
    return due == null ? null : 'Callback booked for ${recentCallWhen(due, now)}';
  }

  /// How a handled row was handled, and by whom (`missedHandledLabel`).
  static String handledLabel(InboundMissedCall call, String? userId) {
    final by = call.handledByUserId;
    final who = by == null ? null : (by == userId ? 'you' : (call.handledByName ?? 'a former member'));
    if (call.handledReason == InboundHandledReason.reached) {
      return who == null ? 'Customer reached' : 'Customer reached by $who';
    }
    if (who == null) return 'Closed automatically';
    return who == 'you' ? 'You' : '${who[0].toUpperCase()}${who.substring(1)}';
  }

  /// Under a reached row: why it closed without anyone marking it.
  static const reachedNote = 'Closed on its own: an agent spoke to the customer after this call.';

  static String emptyTitle({required bool open, required bool filtered, bool team = false}) => filtered
      ? 'Nothing matches that filter'
      : team
          ? 'No missed calls to claim'
          : open
              ? 'No missed calls to follow up'
              : 'No handled missed calls';

  static String emptyBody({required bool open, required bool filtered, bool team = false}) => filtered
      ? 'Clear the filter to see every call.'
      : team
          ? 'When a caller nobody owns rings and nobody answers, the call appears here for anyone on the team to claim.'
          : open
              ? 'When one of your customers rings and nobody answers, the call appears here for you to call them back.'
              : 'Calls marked handled appear here.';

  /// "Showing 12 calls — there are more".
  static String countLine(int count, {required bool more}) =>
      'Showing $count call${count == 1 ? '' : 's'}${more ? ' — there are more' : ''}';

  static String markedAnnouncement(InboundMissedCall call) =>
      'Marked the call from ${callerInSentence(call)} as handled.';
  static String reopenedAnnouncement(InboundMissedCall call) =>
      'Reopened the call from ${callerInSentence(call)}. It is back on the list to follow up.';

  /// A Mark handled that did not go through (`inboundRefusalCopy`): the
  /// console's words for a code, the server's sentence for one it has none for,
  /// the app's own words for no answer.
  static String handledRefusal(Object error) => switch (_code(error)) {
        InboundErrorCode.inboundMissedCallNotFound => 'This missed call isn’t yours to handle, or it no longer exists.',
        InboundErrorCode.inboundDisabled => 'Inbound calls aren’t turned on for this account.',
        _ => _fallback(error, 'We couldn’t mark this call handled. Try again in a moment.'),
      };

  /// A Reopen that did not go through (`reopenRefusalCopy`).
  static String reopenRefusal(Object error) => switch (_code(error)) {
        InboundErrorCode.inboundMissedCallNotFound =>
          'This missed call isn’t yours to reopen, or it no longer exists. Refresh the list.',
        // The organisation's account is on hold: the server's sentence (docs/tenant-access.md TA5).
        _ when onHoldRefusal(error) != null => onHoldRefusal(error)!,
        _ => error is ApiHttpError || error is ApiDecodeError
            ? 'We couldn’t reopen this call. Try again in a moment.'
            : _fallback(error, 'We couldn’t reopen this call. Try again in a moment.'),
      };

  static InboundErrorCode? _code(Object error) =>
      error is ApiHttpError ? ErrorBody.fromJson(error.body).inboundCode : null;

  /// No refusal code we have words for: the server's sentence, else the
  /// error's own (offline, timed out, signed out), else [fallback].
  static String _fallback(Object error, String fallback) {
    if (error is ApiHttpError) return error.message.isNotEmpty && !error.isServerError ? error.message : fallback;
    if (error is ApiError) return error.userMessage;
    return fallback;
  }
}
