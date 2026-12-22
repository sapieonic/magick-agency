import { MessageCircle } from 'lucide-react';
import type { PhoneInviteErrorCode } from '@magick-agency/contracts/api/platform/team';
import { formatSignInNumber, signInNumberLast4 } from '@magick-agency/domain/sign-in-number';
import { CopyableField } from '../../components/common/CopyableField';
import { brand } from '../../brand';
import { useTenant } from '../../contexts/TenantContext';
import { errorCode } from '../../utils/agencyErrors';
import { inviteSignInUrl, isInvitationLink } from './teamInvites';
import styles from './TeamPage.module.css';

/**
 * Inviting an agent by mobile number (docs/mobile-number-sign-in.md §4): what the invite, a new
 * link and turning a paused person's access back on share.
 */

/** Digits and the marks people write between them: a number, not the start of an email address. */
export function looksLikeNumber(value: string): boolean {
  return /\d/.test(value) && /^[\d\s()+.-]+$/.test(value);
}

/**
 * What to do about each refusal, in words (`PHONE_INVITE_ERROR_CODES`). Not `phone_already_member`:
 * the server's own message is shown, because it says who has the number.
 */
const PHONE_REFUSAL_WORDS: Record<Exclude<PhoneInviteErrorCode, 'phone_already_member'>, string> = {
  phone_sign_in_off: 'Signing in with a mobile number is switched off now. Invite this person by email.',
  phone_agents_only: 'This number belongs to somebody who has another role here. A mobile number can be used by agents only, so invite them by email.',
  phone_country_not_allowed: 'We cannot send a code to numbers in this country. Use another number, or invite this person by email.',
  phone_invite_limit: 'Your organisation has reached the limit for invitations to mobile numbers in 24 hours. Try again later, or invite this person by email.',
  phone_released: 'This mobile number is no longer linked to this person. Remove them from the team, then invite them again.',
};

/** The words for a phone refusal, or null for any other error. */
export function phoneRefusal(err: unknown): string | null {
  const code = errorCode(err);
  return code && code in PHONE_REFUSAL_WORDS ? PHONE_REFUSAL_WORDS[code as keyof typeof PHONE_REFUSAL_WORDS] : null;
}

/** WhatsApp, open on a chat with this number and the message written; the supervisor sends it. */
function whatsAppUrl(phone: string, message: string): string {
  return `https://wa.me/${phone.slice(1)}?text=${encodeURIComponent(message)}`;
}

/**
 * The link for a number's invitation, and the ways to pass it on (MN8): we send nothing ourselves.
 * `ph-no-capture`: the WhatsApp link holds the full number and the invitation's token (MN11).
 */
export function PhoneHandoff({ name, phone, link }: {
  /** Null when the person has no name here. */
  name: string | null;
  /** E.164. */
  phone: string;
  /** `sign_in_url`; null when the server has no public address, and the sign-in page does as well. */
  link: string | null | undefined;
}) {
  const { activeTenant } = useTenant();
  const url = link ?? inviteSignInUrl('agent', window.location.origin);
  const oneTime = isInvitationLink(url);
  const message = [
    `Hello${name ? ` ${name}` : ''}, you are invited to join ${activeTenant?.name ?? 'our team'} on ${brand.name} as an agent.`,
    `Open this link and sign in with your mobile number ending ${signInNumberLast4(phone)}:`,
    url,
    ...(oneTime ? ['The link works once. Please do not share it.'] : []),
  ].join('\n');

  return (
    <div className={`${styles.phoneHandoff} ph-no-capture`} data-testid="phone-handoff">
      <p className={styles.handoffLead}>
        We have not sent anything to <strong>{name ?? 'this person'}</strong>{' '}
        (<span className={styles.number}>{formatSignInNumber(phone)}</span>). Send them the link yourself.
        {oneTime && ' It works once, so send it only to them.'}
      </p>
      <CopyableField label={oneTime ? 'Invitation link' : 'Sign-in link'} value={url} mono />
      <a className={`btn-secondary ${styles.whatsApp}`} href={whatsAppUrl(phone, message)} target="_blank" rel="noopener noreferrer">
        <MessageCircle size={14} aria-hidden="true" />
        Share on WhatsApp
      </a>
      <p className={styles.handoffNote}>
        They can also open the app and sign in with this number. They do not need the link for that.
      </p>
    </div>
  );
}
