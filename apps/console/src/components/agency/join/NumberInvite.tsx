import { Fragment, useEffect, useRef, useState } from 'react';
import type { UserCredential } from 'firebase/auth';
import { personSignIn } from '@magick-agency/domain/sign-in-number';
import { useAuth } from '../../../contexts/AuthContext';
import { usePhoneSignInAnswer } from '../../../hooks/usePhoneSignInConfig';
import { LoadingSpinner } from '@magick-agency/web-ui/components/LoadingSpinner';
import { PhoneSignInForm } from '../../auth/phone/PhoneSignInForm';
import type { JoinPending } from './joinPending';
import styles from './AgencyJoin.module.css';

/** An invitation to a number has no other way in, so the form does not wait for `/client-config`. */
const FALLBACK_CALLING_CODES = ['91'];

/**
 * Accepting an invitation to a mobile number (docs/mobile-number-sign-in.md MN5): the number, the
 * code, and the claim. Somebody who already proved a number with this ending accepts at once;
 * somebody signed in any other way is told so and signed out first.
 */
export function NumberInvite({
  last4,
  proved,
  wrongNumbers,
  pending,
  onClaim,
  onUseAnother,
}: {
  last4: string;
  /** This page's code was right and the claim after it failed: a retry needs no new code. */
  proved: boolean;
  /** How many times the server refused the number used (`phone_required`), signed out by now. */
  wrongNumbers: number;
  pending: JoinPending;
  /** Claim with a code (`confirm`), or with whoever is signed in. */
  onClaim: (confirm?: () => Promise<UserCredential>) => Promise<void>;
  onUseAnother: () => Promise<unknown>;
}) {
  const { loading, firebaseUser } = useAuth();
  const offer = usePhoneSignInAnswer();
  // Until Firebase has said who is signed in; a claim raises `loading` again later.
  const [settled, setSettled] = useState(!loading);
  useEffect(() => { if (!loading) setSettled(true); }, [loading]);

  /** They pressed something that brought the form up, so the cursor may go into it. */
  const asked = useRef(false);
  const useAnother = () => {
    asked.current = true;
    void onUseAnother();
  };
  /** Accept as whoever is signed in; the form comes back when that sign-in has ended. */
  const accept = () => {
    asked.current = true;
    void onClaim();
  };

  if (!settled) return <LoadingSpinner size="sm" />;

  const signedInAs = personSignIn({ email: firebaseUser?.email, phone_e164: firebaseUser?.phoneNumber });
  const sameEnding = firebaseUser?.phoneNumber?.endsWith(last4) ?? false;

  if (proved || sameEnding) {
    return (
      <div className={styles.mismatchActions}>
        {signedInAs && !proved && (
          <p className={styles.mismatchBody}>
            You are signed in with <strong className={styles.strong}>{signedInAs}</strong>.
          </p>
        )}
        <button type="button" className="btn-primary" onClick={accept} disabled={pending !== null}>
          {pending === 'phone' ? 'Accepting…' : proved ? 'Try again' : 'Accept invitation'}
        </button>
        <button type="button" className="btn-secondary" onClick={useAnother} disabled={pending !== null}>
          {pending === 'decline' ? 'Signing out…' : 'Use a different number'}
        </button>
      </div>
    );
  }

  if (firebaseUser) {
    return (
      <div className={styles.mismatch} data-testid="signed-in-elsewhere">
        <h2 className={styles.mismatchTitle}>You are signed in with another account</h2>
        <p className={styles.mismatchBody}>
          {signedInAs && <>You are signed in as <strong className={styles.strong}>{signedInAs}</strong>. </>}
          This invitation is only for the mobile number ending {last4}. Sign out, then enter that number.
        </p>
        <div className={styles.mismatchActions}>
          <button type="button" className="btn-primary" onClick={useAnother} disabled={pending !== null}>
            {pending === 'decline' ? 'Signing out…' : 'Sign out and use that number'}
          </button>
        </div>
      </div>
    );
  }

  // Switched off since the invitation went out: they could join, but not sign in again later (MN9).
  if (offer?.enabled === false) {
    return (
      <p className={styles.mismatchBody} role="status">
        Signing in with a mobile number is not available right now. Ask your supervisor.
      </p>
    );
  }

  return (
    // Keyed, so a refused number starts again from an empty number field.
    <Fragment key={wrongNumbers}>
      {wrongNumbers > 0 && (
        <div className={`${styles.mismatch} ${styles.wrongNumber}`} role="alert">
          <p className={styles.mismatchBody}>
            This invitation is for a different mobile number, also ending {last4}, so we have signed you
            out. Check the number and try again, or ask your supervisor which number they invited.
          </p>
        </div>
      )}
      <PhoneSignInForm
        autoFocus={asked.current || wrongNumbers > 0}
        callingCodes={offer?.calling_codes ?? FALLBACK_CALLING_CODES}
        expectedLast4={last4}
        submitLabel="Accept invitation"
        onCode={onClaim}
      />
    </Fragment>
  );
}
