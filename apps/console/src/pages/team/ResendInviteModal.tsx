import { useState } from 'react';
import { Send } from 'lucide-react';
import { Modal } from '@magick-agency/web-ui/components/Modal';
import { useTenant } from '../../contexts/TenantContext';
import { resendInvite } from '../../api/invites';
import { CopyableField } from '../../components/common/CopyableField';
import { personSignIn } from '@magick-agency/domain/sign-in-number';
import type { ResendInviteResult, TenantMember } from '../../types/team';
import { PhoneHandoff, phoneRefusal } from './phoneInvite';
import { isInvitationLink } from './teamInvites';
import styles from './TeamPage.module.css';

/**
 * The resend itself: one confirmation, then the same hand-off the invite modal
 * gives.
 *
 * A confirmation rather than a bare menu item that fires, because a resend is not
 * idempotent from the recipient's side — the server revokes the outstanding token
 * first, so pressing this INVALIDATES a link that may be sitting unread in the
 * invitee's inbox. A supervisor who meant to press "Change Role" must not discover
 * that by having broken the link they were about to be asked about.
 *
 * Offered for every role now, not only agents — see `invitationIsResendable` —
 * because every role's invitation is a token link with a page to land on.
 *
 * The outcome reads `invite_email.sent` exactly as {@link InviteModal} does, and
 * for the same reason: whether anybody was told is the server's answer, per
 * deployment, and the panel must not claim either way on its own.
 */
export function ResendInviteModal({
  member,
  onClose,
  onResent,
}: {
  member: TenantMember;
  onClose: () => void;
  /** Refresh the list — the membership itself is untouched, but its invite is not. */
  onResent: () => void;
}) {
  const { tenantId } = useTenant();
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ResendInviteResult | null>(null);

  const handleResend = async () => {
    if (!tenantId) return;
    setSubmitting(true);
    setError(null);
    try {
      const answer = await resendInvite(tenantId, member.membership.id);
      setResult(answer ?? {});
      onResent();
    } catch (err) {
      setError(phoneRefusal(err) ?? (err instanceof Error ? err.message : 'Could not send that invitation'));
    } finally {
      setSubmitting(false);
    }
  };

  // Not while it is being made: the old link is dead already, and the new one is shown here only.
  const close = () => {
    if (!submitting) onClose();
  };

  const emailed = result?.invite_email?.sent === true;
  /** Their email address, or the number of somebody who has none: then nothing is sent (MN8). */
  const signIn = personSignIn(member.user) ?? '';
  const phone = member.user.email === null ? member.user.phone_e164 : null;

  return (
    <Modal
      open
      size="sm"
      onClose={close}
      title={result ? (emailed ? 'Invitation sent' : 'Now send them the link') : phone ? 'New invitation link' : 'Resend invitation'}
    >
      {result && phone ? (
        <PhoneHandoff name={member.user.display_name} phone={phone} link={result.sign_in_url} />
      ) : result ? (
        <>
          {emailed ? (
            <p className={styles.handoffLead} data-testid="resend-emailed">
              We’ve emailed <strong>{signIn}</strong> a new link. Any
              earlier one has stopped working.
            </p>
          ) : (
            <p className={styles.handoffLead} data-testid="resend-handoff">
              <strong>{signIn}</strong> has a new invitation, but we didn’t
              email them — send them the link yourself. Any earlier one has stopped
              working.
            </p>
          )}
          <CopyableField label="Their email" value={signIn} mono />
          {/*
            The server's link, and only the server's. There is no client-side
            derivation for this one: the useful link carries the freshly
            minted TOKEN, which only the server has ever seen. Where it answers
            `null` (no `CONSOLE_BASE_URL` configured) the honest thing is to say
            so rather than to substitute the sign-in page, which is a URL that
            looks like the invitation and claims nothing.

            The label follows the link, for the reason the Invite modal's does: a
            server from before every role had a token answers a non-agent resend
            with a sign-in DOOR, and calling that the invitation would promise a
            token it does not carry. Resend is offered for every role now, so that
            answer is reachable from here for the first time.
          */}
          {result.sign_in_url ? (
            <>
              <CopyableField
                label={isInvitationLink(result.sign_in_url) ? 'Invitation link' : 'Sign-in link'}
                value={result.sign_in_url}
                mono
              />
              {!isInvitationLink(result.sign_in_url) && (
                <p className={styles.handoffNote} data-testid="resend-door-link">
                  This is a sign-in page, not a one-time invitation, so they have to sign
                  in with this exact address for the invite to find them.
                </p>
              )}
            </>
          ) : (
            <p className={styles.handoffNote} data-testid="resend-no-link">
              We could not build the link to send. Ask your administrator to set the
              app’s public address, then resend.
            </p>
          )}
        </>
      ) : (
        <>
          <p className={styles.handoffLead}>
            {phone
              ? <>Make a new link for <strong>{member.user.display_name ?? signIn}</strong>, for you to send to them.</>
              : <>Send <strong>{signIn}</strong> a new invitation.</>}{' '}
            Any earlier link stops working straight away, so only do this if they still need one.
          </p>
          {error && <p className="error-text" role="alert">{error}</p>}
        </>
      )}
      <div className={styles.modalFooter}>
        {result ? (
          <button type="button" className="btn-primary" onClick={onClose} data-autofocus="true">
            Done
          </button>
        ) : (
          <>
            <button type="button" className="btn-secondary" onClick={close} disabled={submitting}>
              Cancel
            </button>
            <button
              type="button"
              className="btn-primary"
              onClick={handleResend}
              disabled={submitting}
              data-autofocus="true"
            >
              <Send size={14} />
              {phone ? (submitting ? 'Making…' : 'Make new link') : (submitting ? 'Sending...' : 'Send invitation')}
            </button>
          </>
        )}
      </div>
    </Modal>
  );
}
