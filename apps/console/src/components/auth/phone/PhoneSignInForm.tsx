import { useEffect, useId, useRef, type FormEvent } from 'react';
import { searchCountryLabel } from '@magick-agency/domain/customer-search-number';
import { signInCountries } from '@magick-agency/domain/sign-in-number';
import { usePhoneCode, type PhoneCodeOptions } from './usePhoneCode';
import styles from './PhoneSignInForm.module.css';

/**
 * The two steps of signing in with a mobile number, for the sign-in page and an invitation to a
 * number (docs/mobile-number-sign-in.md §4). `ph-no-capture`: the number is on screen throughout,
 * and it never reaches analytics (MN11).
 */
export function PhoneSignInForm({
  submitLabel,
  autoFocus = false,
  ...options
}: PhoneCodeOptions & {
  /** Put the cursor in the number field at once: only where the person just asked for this form. */
  autoFocus?: boolean;
  /** What a right code does here: "Sign in", or "Accept invitation". */
  submitLabel: string;
}) {
  const phone = usePhoneCode(options);
  const { callingCodes, expectedLast4 } = options;
  const { step, error, busy } = phone;
  const id = useId();
  const field = useRef<HTMLInputElement>(null);

  // To the field on each step, and back to it when something is wrong with what is in it.
  const arriving = useRef(!autoFocus);
  useEffect(() => {
    if (!arriving.current) field.current?.focus();
    arriving.current = false;
  }, [step, phone.sentCount]);
  useEffect(() => { if (error && !busy) field.current?.focus(); }, [error, busy]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (step === 'number') phone.sendCode();
    else phone.submitCode();
  };

  return (
    <form className={`${styles.form} ph-no-capture`} onSubmit={submit} noValidate>
      {step === 'number' ? (
        <>
          {callingCodes.length > 1 && (
            <div>
              <label htmlFor={`${id}-country`}>Country</label>
              <select
                id={`${id}-country`}
                value={phone.callingCode}
                onChange={(e) => phone.pickCallingCode(e.target.value)}
              >
                {signInCountries(callingCodes).map((c) => (
                  <option key={c.callingCode} value={c.callingCode}>{searchCountryLabel(c)}</option>
                ))}
              </select>
            </div>
          )}
          <div>
            <label htmlFor={`${id}-number`}>Mobile number</label>
            <div className={styles.numberRow}>
              <span className={styles.prefix} aria-hidden="true">+{phone.callingCode}</span>
              <input
                ref={field}
                id={`${id}-number`}
                type="tel"
                inputMode="tel"
                autoComplete="tel-national"
                value={phone.number}
                onChange={(e) => phone.setNumber(e.target.value)}
                aria-describedby={error ? `${id}-help ${id}-error` : `${id}-help`}
                aria-invalid={error ? true : undefined}
              />
            </div>
            <p id={`${id}-help`} className={styles.help}>
              {expectedLast4
                ? `Use the number ending ${expectedLast4}. We will send a code to it by SMS.`
                : 'We will send a code to this number by SMS.'}
            </p>
          </div>
        </>
      ) : (
        <div>
          <p className={styles.sentTo}>
            We sent a 6-digit code by SMS to <strong>{phone.sentTo}</strong>.{' '}
            <button type="button" className={styles.link} onClick={phone.changeNumber} disabled={busy !== null}>
              Change<span className="sr-only"> number</span>
            </button>
          </p>
          <label htmlFor={`${id}-code`}>Code from the SMS</label>
          <input
            ref={field}
            id={`${id}-code`}
            className={styles.code}
            type="text"
            inputMode="numeric"
            autoComplete="one-time-code"
            value={phone.code}
            onChange={(e) => phone.setCode(e.target.value)}
            readOnly={busy === 'checking'}
            aria-describedby={error ? `${id}-error` : undefined}
            aria-invalid={error ? true : undefined}
          />
        </div>
      )}

      {error && <div id={`${id}-error`} className={styles.error} role="alert">{error}</div>}

      <button type="submit" className="btn-primary" disabled={busy !== null}>
        {step === 'number'
          ? (busy === 'sending' ? 'Sending code…' : 'Send code')
          : (busy === 'checking' ? 'Checking code…' : submitLabel)}
      </button>

      {step === 'code' && (
        <p className={styles.resend}>
          {busy === 'sending' ? (
            'Sending a new code…'
          ) : phone.secondsLeft > 0 ? (
            `No SMS? You can send it again in ${phone.secondsLeft} s.`
          ) : (
            <>
              No SMS?{' '}
              <button type="button" className={styles.link} onClick={phone.sendAgain} disabled={busy !== null}>
                Send again
              </button>
            </>
          )}
        </p>
      )}
      {/* The countdown in words, twice: read out each second it would talk over the typing. */}
      <p className="sr-only" role="status">
        {step !== 'code' ? '' : phone.secondsLeft > 0
          ? (phone.sentCount > 1 ? 'We sent a new code.' : 'We sent a code by SMS.')
          : 'You can send the code again now.'}
      </p>
      {/* Where Firebase draws its invisible reCAPTCHA. */}
      <div ref={phone.recaptchaRef} />
    </form>
  );
}
