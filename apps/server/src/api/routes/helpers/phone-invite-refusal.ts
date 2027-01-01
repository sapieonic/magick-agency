import type { FastifyReply } from 'fastify';
import { ROLE_NEEDS_EMAIL, type PhoneInviteErrorCode } from '@magick-agency/contracts/api/platform/team';
import type { UserRecord } from '@magick-agency/db/models/user.model';
import { PENDING_UID_PREFIX } from '../../../auth/firebase-identity.js';
import { sendRefusal } from './refusal.js';

/**
 * A role change refused for a person without an email address (MN3): the tenant's, a super admin's
 * and an access save.
 */
export const ROLE_NEEDS_EMAIL_MESSAGE =
  'This person signs in with a mobile number, so they can only be an agent. For any other role, invite them by email address.';

/** The same, as the 409 of the two role routes. */
export function sendRoleNeedsEmail(reply: FastifyReply): FastifyReply {
  return sendRefusal(reply, 409, ROLE_NEEDS_EMAIL, ROLE_NEEDS_EMAIL_MESSAGE);
}

/** Every refusal of an invitation to a mobile number (docs/mobile-number-sign-in.md), in one place. */
const REFUSALS: Record<Exclude<PhoneInviteErrorCode, 'phone_already_member'>, { status: number; message: string }> = {
  phone_sign_in_off: {
    status: 409,
    message: 'Inviting by mobile number is not switched on. Invite the person by email address.',
  },
  phone_agents_only: {
    status: 400,
    message: 'Only agents can be invited by mobile number. For any other role, invite the person by email address.',
  },
  phone_country_not_allowed: {
    status: 400,
    message: 'We cannot send a code to numbers in this country. Use another number.',
  },
  phone_invite_limit: {
    status: 429,
    message: 'Your organisation has reached its limit of invitations to mobile numbers in 24 hours. Try again later.',
  },
  phone_released: {
    status: 409,
    message: 'This mobile number is no longer linked to this person. Remove them and invite them again.',
  },
};

/** `retryAfterSeconds`: on `phone_invite_limit`, when the next invitation may go out. */
export function sendPhoneInviteRefusal(
  reply: FastifyReply,
  code: keyof typeof REFUSALS,
  opts: { retryAfterSeconds?: number } = {},
): FastifyReply {
  const { status, message } = REFUSALS[code];
  return sendRefusal<PhoneInviteErrorCode>(reply, status, code, message, opts);
}

/** The number holds one of the seats already: whose it is and, when they never came, what to do. */
export function sendAlreadyOnTeam(reply: FastifyReply, user: UserRecord): FastifyReply {
  const name = user.display_name?.trim();
  const pending = user.firebase_uid.startsWith(PENDING_UID_PREFIX);
  return sendRefusal<PhoneInviteErrorCode>(
    reply,
    409,
    'phone_already_member',
    `This number is already on your team${name ? `, as ${name}` : ''}.`
      + (pending
        ? ' To send a new link, open their menu on the Team page and choose New invitation link.'
        : ' They can sign in with it.'),
  );
}
