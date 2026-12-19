import { createChildLogger } from '@magick-agency/observability';
import { hasPermission, ROLE_HIERARCHY } from '@magick-agency/contracts/rbac';
import type { MembershipRole } from '@magick-agency/db/models/membership.model';
import { membershipRepository } from '@magick-agency/db/repositories/membership.repository';
import { tenantRepository } from '@magick-agency/db/repositories/tenant.repository';
import { userRepository } from '@magick-agency/db/repositories/user.repository';
import { config } from '../config/index.js';
import { sendEmail } from './mailjet.client.js';
import { buildDedupeKey } from './engine/deliver.js';
import { findNotificationEvent } from './engine/catalog.js';
import { renderInviteClaimedOtherAddressEmail } from './templates/invite-claimed-other-address.template.js';
import { notificationDeliveryRepository } from '../db/repositories/notification-delivery.repository.js';
import { notificationPreferenceRepository } from '../db/repositories/notification-preference.repository.js';

const log = createChildLogger({ component: 'invite-claimed-other-address-email' });

/**
 * "An agent invitation was accepted with a different email address"
 * (`team.member.joined_with_other_address`, docs/security.md SEC32).
 *
 * An agent's invitation is the one that may still be accepted by a sign-in on another address
 * (B25, SEC31): an agent whose only Google account is personal must get in. The audit row records
 * the mismatch (`email_matched: false`), but nobody reads an audit row unprompted, so the person
 * who sent the invitation is told, with both addresses, and can remove a stranger at once.
 *
 * ── Who gets it ──────────────────────────────────────────────────────────────
 * The invitation's sender (`invited_by`), only while they still hold an active seat that may
 * invite people (`user.invite`) and reaches the seat that was claimed (organisation-wide, or that
 * account), and only when they have not turned the event off (default on). Nobody else: the
 * invitation is theirs, and the audit log is there for everyone who may read it.
 *
 * ── Once ─────────────────────────────────────────────────────────────────────
 * The delivery ledger is claimed per invitation (`invite-claim:<invite id>`) before the send,
 * failing closed as the other notices do.
 *
 * Total: never throws, and the claim does not wait on it (a mail outage must not hold an agent at
 * the door).
 */

export const INVITE_CLAIMED_OTHER_ADDRESS_EVENT = 'team.member.joined_with_other_address' as const;

export interface InviteClaimedOtherAddress {
  inviteId: string;
  tenantId: string;
  /** The claimed seat's account; null for an organisation-wide seat. */
  accountId: string | null;
  invitedBy: string | null;
  invitedEmail: string;
  claimedEmail: string | null;
  claimantName: string | null;
}

export type InviteClaimedNoticeOutcome = 'sent' | 'skipped' | 'failed';

/** Does one of these seats let its holder invite people onto `accountId`'s seat? */
function mayInviteOnto(
  seats: ReadonlyArray<{ role: MembershipRole; account_id: string | null; status: string }>,
  accountId: string | null,
): boolean {
  let best: MembershipRole | null = null;
  for (const seat of seats) {
    if (seat.status !== 'active') continue;
    // An organisation-wide seat reaches every account; an account's seat reaches only its own, and
    // never an organisation-wide seat.
    const reaches = seat.account_id === null || (accountId !== null && seat.account_id === accountId);
    if (!reaches) continue;
    if (best === null || ROLE_HIERARCHY[seat.role] > ROLE_HIERARCHY[best]) best = seat.role;
  }
  return best !== null && hasPermission(best, 'user.invite');
}

export async function notifyInviterOfOtherAddressClaim(
  input: InviteClaimedOtherAddress,
): Promise<InviteClaimedNoticeOutcome> {
  try {
    if (!input.invitedBy) return 'skipped';
    if (!config.mailjet) {
      log.debug({ inviteId: input.inviteId }, 'Invite claim notice skipped: no mailjet block configured');
      return 'skipped';
    }
    const seats = await membershipRepository.findByUserAndTenant(input.invitedBy, input.tenantId);
    if (!mayInviteOnto(seats, input.accountId)) {
      log.info({ inviteId: input.inviteId }, 'Invite claim notice skipped: the inviter no longer manages this seat');
      return 'skipped';
    }
    try {
      const event = findNotificationEvent(INVITE_CLAIMED_OTHER_ADDRESS_EVENT);
      const stored = await notificationPreferenceRepository
        .findForUsersAndEvent(input.tenantId, INVITE_CLAIMED_OTHER_ADDRESS_EVENT, [input.invitedBy]);
      const enabled = stored.find((row) => row.user_id === input.invitedBy)?.enabled ?? event?.defaultEnabled ?? true;
      if (!enabled) return 'skipped';
    } catch (err) {
      // Fails open, as the other notices' preference reads do: a security notice missed is worse
      // than one the inviter had turned off.
      log.error({ err, inviteId: input.inviteId }, 'Invite claim notice preference lookup failed; sending');
    }
    const inviter = await userRepository.findById(input.invitedBy);
    const address = inviter?.status === 'active' ? inviter.email?.trim() : '';
    if (!address) return 'skipped';

    let claims: Array<{ id: string; recipient: string }>;
    try {
      claims = await notificationDeliveryRepository.claim({
        eventKey: INVITE_CLAIMED_OTHER_ADDRESS_EVENT,
        tenantId: input.tenantId,
        accountId: input.accountId,
        dedupeKey: buildDedupeKey('invite-claim', input.inviteId),
        recipients: [address.toLowerCase()],
      });
    } catch (err) {
      log.error({ err, inviteId: input.inviteId }, 'Invite claim notice delivery claim failed; withholding rather than risking a duplicate');
      return 'failed';
    }
    const claim = claims[0];
    if (!claim) return 'skipped';

    const tenant = await tenantRepository.findById(input.tenantId).catch(() => null);
    const rendered = renderInviteClaimedOtherAddressEmail({
      tenantId: input.tenantId,
      accountId: input.accountId,
      organisationName: tenant?.name ?? null,
      invitedEmail: input.invitedEmail,
      claimedEmail: input.claimedEmail,
      claimantName: input.claimantName,
      brandName: config.brand.name,
      brandAccent: config.brand.accent,
    }, config.consoleBaseUrl);

    const ok = await sendEmail({
      to: [{ email: address }],
      subject: rendered.subject,
      textBody: rendered.textBody,
      htmlBody: rendered.htmlBody,
    });
    await notificationDeliveryRepository
      .recordOutcome(claim.id, ok ? 'sent' : 'failed', ok ? null : 'transport reported failure')
      .catch((err: unknown) => log.error({ err, deliveryId: claim.id, inviteId: input.inviteId }, 'Invite claim notice outcome not recorded'));
    return ok ? 'sent' : 'failed';
  } catch (err) {
    log.error({ err, inviteId: input.inviteId }, 'Invite claim notice failed');
    return 'failed';
  }
}
