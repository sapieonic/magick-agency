/**
 * The "your invitation was accepted with a different email address" email
 * (`team.member.joined_with_other_address`, docs/security.md SEC32), sent to the person who sent an
 * agent's invitation when it was accepted by a sign-in on another address (B25 keeps that claim
 * open for agents only, SEC31). It names both addresses, so the inviter can tell at a glance
 * whether it is the person they meant, and links to Team, where Remove undoes it.
 *
 * A pure function of the facts and the console origin, so the copy and the link are tested
 * without a transport. Simple Indian English, British spelling.
 */
import { consoleScopePrefix } from '@magick-agency/contracts/api/platform/console-urls';
import { escapeHtml } from '../escape-html.js';
import { DEFAULT_BRAND_ACCENT } from './invite-email.layout.js';

export interface InviteClaimedOtherAddressInput {
  tenantId: string;
  /** The seat's account; null for an organisation-wide seat. */
  accountId: string | null;
  /** The organisation's name; null renders the sentence without it. */
  organisationName: string | null;
  invitedEmail: string;
  /** The address the sign-in carried; null when it carried none (a phone sign-in). */
  claimedEmail: string | null;
  /** The name the sign-in carried, if any. */
  claimantName: string | null;
  brandName: string;
  brandAccent?: string;
}

export interface RenderedInviteClaimedEmail {
  subject: string;
  textBody: string;
  htmlBody: string;
  /** The Team page link, or null without a configured console origin. */
  url: string | null;
}

/** Team (`/settings/team`), in the seat's account when it has one. Null with no origin. */
export function teamPageUrl(
  target: { tenantId: string; accountId: string | null },
  consoleBaseUrl: string | undefined,
): string | null {
  if (!consoleBaseUrl) return null;
  const origin = consoleBaseUrl.replace(/\/+$/, '');
  const path = '/settings/team';
  return target.accountId
    ? `${origin}${consoleScopePrefix({ tenantId: target.tenantId, accountId: target.accountId })}${path}`
    : `${origin}${path}`;
}

export function renderInviteClaimedOtherAddressEmail(
  input: InviteClaimedOtherAddressInput,
  consoleBaseUrl: string | undefined,
): RenderedInviteClaimedEmail {
  const url = teamPageUrl(input, consoleBaseUrl);
  const accent = input.brandAccent ?? DEFAULT_BRAND_ACCENT;
  const where = input.organisationName?.trim() ? ` to ${input.organisationName.trim()}` : '';
  const who = input.claimantName?.trim() ? `${input.claimantName.trim()}, ` : '';
  const signedInWith = input.claimedEmail?.trim()
    ? `signed in with ${input.claimedEmail.trim()}`
    : 'signed in without an email address';

  const subject = 'An agent invitation was accepted with a different email address';
  const lines = [
    `The agent invitation${where} you sent to ${input.invitedEmail} was accepted by ${who}${signedInWith}.`,
    'If you know this is the person you invited, there is nothing to do.',
    'If not, remove them from Team straight away. They lose access at once, and you can send the invitation again.',
  ];
  const action = 'Open Team';

  const textBody = [
    ...lines,
    '',
    ...(url ? [`${action}: ${url}`, ''] : []),
    `Sent by ${input.brandName}`,
  ].join('\n');

  const htmlBody = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 560px; margin: 0 auto; padding: 24px; color: #1a1a2e; background-color: #ffffff;">
      <h2 style="margin: 0 0 16px; color: #1a1a2e;">${escapeHtml(subject)}</h2>
      ${lines.map((line) => `<p style="margin: 0 0 12px; font-size: 14px; color: #333333;">${escapeHtml(line)}</p>`).join('\n      ')}
      ${url ? `<p style="margin-top: 20px;"><a href="${escapeHtml(url)}" style="color: ${accent}; text-decoration: none; font-weight: 500;">${action} &rarr;</a></p>` : ''}
      <p style="margin-top: 24px; font-size: 12px; color: #999999;">Sent by ${escapeHtml(input.brandName)}</p>
    </div>
  `.trim();

  return { subject, textBody, htmlBody, url };
}
