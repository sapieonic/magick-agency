/// The app's words for an organisation's account on hold: the fixed copy of
/// docs/tenant-access.md §8, which the console and super-admin keep too (TA18).
/// The banner's main line is the server's (`TenantAccessView.message`: the
/// agent message for an agent, the super admin's message for staff), and a
/// refused write shows the server's sentence (`ApiHttpError.userMessage`).
abstract final class TenantAccessCopy {
  /// Beside every control the hold turns off.
  static const notAvailable = 'Not available while on hold';

  /// The station's "No calls right now" while on hold (TA50): the campaign was paused by the hold,
  /// which has no end, so not "for a short while".
  static const callsPausedOnHold = 'Calls are paused while your organisation’s account is on hold.';

  /// A paused campaign's line on My campaigns while on hold (TA50, §8's campaign status). The
  /// assignment carries no pause reason; on hold no campaign of the account dials.
  static const campaignPausedOnHold = 'Paused: account on hold';

  /// Under a staff banner: "On hold since 13 Dec 2026, 3:00 PM" in the phone's zone.
  static String onHoldSince(DateTime since) => 'On hold since ${formatOnHoldSince(since)}';
}

const _months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/// `13 Dec 2026, 3:00 PM` (d MMM yyyy, h:mm a) in the phone's zone.
String formatOnHoldSince(DateTime t) {
  final l = t.toLocal();
  final h = l.hour % 12 == 0 ? 12 : l.hour % 12;
  final m = l.minute.toString().padLeft(2, '0');
  return '${l.day} ${_months[l.month - 1]} ${l.year}, $h:$m ${l.hour < 12 ? 'AM' : 'PM'}';
}
