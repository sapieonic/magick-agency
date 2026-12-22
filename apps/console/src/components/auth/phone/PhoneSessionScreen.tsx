import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { PendingPhoneInvitation, SessionRefusalCode } from '../../../types/auth';
import { roleLabel } from '../../../utils/agencyInviteJoinCopy';
import { sessionRefusalCode } from '../../../utils/sessionRefusal';
import styles from './PhoneSessionScreen.module.css';

/** The request failed, by the network or by us: true for either. */
const FAILED = 'That did not work. Check your internet, wait for a minute and try again.';

/**
 * Somebody proved their mobile number and still has no session: what happened, and what to do
 * (docs/mobile-number-sign-in.md MN6). The code is spent, so every action works from the number
 * already proved, not from a new code.
 */
export function PhoneSessionScreen({
  number,
  refusal,
  invitations,
  onOpen,
  onSignOut,
}: {
  /** Their own number, as they read it. */
  number: string;
  /** Null when nobody refused: the request itself failed. */
  refusal: SessionRefusalCode | null;
  invitations: readonly PendingPhoneInvitation[];
  /** Ask for the session again; `accept` takes the invitations. Rejects when it is refused again. */
  onOpen: (options: { accept: boolean }) => Promise<unknown>;
  onSignOut: () => Promise<void>;
}) {
  const [busy, setBusy] = useState<'open' | 'sign_out' | null>(null);
  /** Under the screen it happened on: a new answer brings a new screen, which says it all. */
  const [error, setError] = useState<{ on: SessionRefusalCode | null; text: string } | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  // This replaces the form under somebody's hands, so focus goes to what it says.
  useEffect(() => { heading.current?.focus(); }, [refusal]);

  const act = async (kind: 'open' | 'sign_out', run: () => Promise<unknown>, refusedAgain = FAILED) => {
    setBusy(kind);
    setError(null);
    try {
      await run();
    } catch (err) {
      setError({ on: refusal, text: sessionRefusalCode(err) ? refusedAgain : FAILED });
    } finally {
      setBusy(null);
    }
  };
  const open = (accept: boolean, refusedAgain?: string) => void act('open', () => onOpen({ accept }), refusedAgain);

  const screen = ((): {
    title: string; body: ReactNode; primary?: { label: string; busy: string; run: () => void }; out: string;
  } => {
    switch (refusal) {
      case 'invite_pending':
        return {
          ...pendingCopy(number, invitations),
          primary: {
            label: 'Accept',
            busy: 'Accepting…',
            run: () => open(true, 'We could not accept the invitation. Tell your supervisor.'),
          },
          out: 'Not now',
        };
      case 'invite_expired':
        return {
          title: 'Your invitation has expired',
          body: (
            <p>
              The invitation to <strong>{number}</strong> can no longer be used. Ask your supervisor to
              send it again. Then press “Check again”.
            </p>
          ),
          primary: {
            label: 'Check again',
            busy: 'Checking…',
            run: () => open(false, 'There is no new invitation yet. Ask your supervisor to send it again.'),
          },
          out: 'Use a different number',
        };
      case 'no_membership':
        return {
          title: 'This number is not invited',
          body: (
            <p>
              Nobody has invited <strong>{number}</strong> yet. If your supervisor invited another
              number, use that one. If not, ask them to invite this number. Then press “Check again”.
            </p>
          ),
          primary: {
            label: 'Check again',
            busy: 'Checking…',
            run: () => open(false, 'This number is still not invited. Ask your supervisor to invite it.'),
          },
          out: 'Use a different number',
        };
      default:
        return {
          title: 'We could not sign you in',
          body: (
            <p>
              We could not open your account just now. Check your internet, wait for a minute and try
              again. You do not need a new code.
            </p>
          ),
          primary: { label: 'Try again', busy: 'Trying again…', run: () => open(false) },
          out: 'Sign out',
        };
    }
  })();

  return (
    <div className={`${styles.screen} ph-no-capture`}>
      <h1 className={styles.title} tabIndex={-1} ref={heading}>{screen.title}</h1>
      <div className={styles.body}>{screen.body}</div>
      {error?.on === refusal && <div className={styles.error} role="alert">{error.text}</div>}
      <div className={styles.actions}>
        {screen.primary && (
          <button type="button" className="btn-primary" onClick={screen.primary.run} disabled={busy !== null}>
            {busy === 'open' ? screen.primary.busy : screen.primary.label}
          </button>
        )}
        <button
          type="button"
          className={screen.primary ? 'btn-secondary' : 'btn-primary'}
          onClick={() => void act('sign_out', onSignOut)}
          disabled={busy !== null}
        >
          {busy === 'sign_out' ? 'Signing out…' : screen.out}
        </button>
      </div>
    </div>
  );
}

/** A mobile number is an agent's (MN3); the label alone for any role added later. */
const asRole = (role: PendingPhoneInvitation['role']) => (role === 'agent' ? 'an agent' : roleLabel(role));

/** "Accept invitation from Acme?", or the list when several organisations invited the number. */
function pendingCopy(number: string, invitations: readonly PendingPhoneInvitation[]): { title: string; body: ReactNode } {
  const [first] = invitations;
  if (invitations.length > 1) {
    return {
      title: `Accept ${invitations.length} invitations?`,
      body: (
        <>
          <p><strong>{number}</strong> is invited by:</p>
          <ul>
            {invitations.map((invitation, i) => <li key={i}>{invitationLine(invitation)}</li>)}
          </ul>
        </>
      ),
    };
  }
  return {
    title: first?.tenant_name ? `Accept invitation from ${first.tenant_name}?` : 'Accept your invitation?',
    body: (
      <p>
        {first?.inviter_name ? <><strong>{first.inviter_name}</strong> invited</> : 'You are invited with'}{' '}
        <strong>{number}</strong>{first ? <> to join as {asRole(first.role)}</> : null}.
      </p>
    ),
  };
}

function invitationLine({ tenant_name: organisation, inviter_name: inviter, role }: PendingPhoneInvitation): string {
  const what = `${organisation ?? 'An organisation'}, as ${asRole(role)}`;
  return inviter ? `${what} (invited by ${inviter})` : what;
}
