import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useSuperAdmin } from '../../contexts/SuperAdminContext';
import {
  SuperAdminApiError,
  startMfaEnrolment,
  confirmMfaEnrolment,
  verifyMfa,
} from '../../api/super-admin';
import type {
  SuperAdminMfaEnrolStartResponse,
  SuperAdminSessionResponse,
} from '@magick-agency/contracts/api/platform/super-admin';
import { PasswordInput } from '@magick-agency/web-ui/components/PasswordInput';
import { brand } from '../../brand';
import { Logo } from '../../components/common/Logo';
import { MfaQrCode } from '../../components/auth/MfaQrCode';
import styles from './SuperAdminLoginPage.module.css';

/**
 * The admin sign-in page, in two steps (docs/security.md §3, SEC40–SEC48). This app has no
 * Firebase sign-in, so there are no customer tabs, Google button, forgot-password view, promo
 * banner or festive decor.
 *
 * 1. Email and password → a five-minute challenge (never a session).
 * 2. An admin with two-step sign-in types the six-digit code from their authenticator app, or
 *    one of their recovery codes. An admin without it sets it up first: scan the QR code (or
 *    type the key), confirm with the first code, then save the ten recovery codes shown once.
 *
 * The session is kept only once the second step has passed (`completeSignIn`).
 */

type Step =
  | { kind: 'password' }
  | { kind: 'verify'; challenge: string; recovery: boolean }
  | { kind: 'enrol'; challenge: string; setup: SuperAdminMfaEnrolStartResponse }
  | { kind: 'codes'; session: SuperAdminSessionResponse; codes: string[] }
  | { kind: 'codes-left'; session: SuperAdminSessionResponse; left: number };

export const SIGN_IN_COPY = {
  wrongPassword: 'The email or password is not right.',
  wrongCode: 'That code did not work. Each code works once: wait for the next one in your app and try again.',
  wrongRecoveryCode: 'That recovery code did not work. Check it, or use another one. Each code works once.',
  timedOut: 'Your sign-in timed out. Start again.',
  failed: 'Sign-in failed',
} as const;

function apiCode(err: unknown): string | undefined {
  if (!(err instanceof SuperAdminApiError)) return undefined;
  const details = err.details as { code?: unknown } | null;
  return typeof details?.code === 'string' ? details.code : undefined;
}

export default function SuperAdminLoginPage() {
  const navigate = useNavigate();
  const { login, completeSignIn, loading } = useSuperAdmin();
  const [step, setStep] = useState<Step>({ kind: 'password' });
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [saved, setSaved] = useState(false);
  const [copied, setCopied] = useState(false);

  /** Shows the error for a second-step failure; a lapsed challenge goes back to step one. */
  const secondStepFailed = (err: unknown, wrong: string) => {
    if (apiCode(err) === 'mfa_challenge_expired') {
      setStep({ kind: 'password' });
      setPassword('');
      setCode('');
      setError(SIGN_IN_COPY.timedOut);
      return;
    }
    if (err instanceof SuperAdminApiError && err.statusCode === 401) {
      setError(wrong);
      return;
    }
    setError(err instanceof Error ? err.message : SIGN_IN_COPY.failed);
  };

  const finish = async (session: SuperAdminSessionResponse) => {
    await completeSignIn(session);
    navigate('/');
  };

  const run = async (work: () => Promise<void>) => {
    setError(null);
    setSubmitting(true);
    try {
      await work();
    } finally {
      setSubmitting(false);
    }
  };

  const handlePassword = (e: React.FormEvent) => {
    e.preventDefault();
    void run(async () => {
      try {
        const challenge = await login(email, password);
        setCode('');
        if (challenge.mfa === 'verify') {
          setStep({ kind: 'verify', challenge: challenge.challenge_token, recovery: false });
          return;
        }
        const setup = await startMfaEnrolment(challenge.challenge_token);
        setStep({ kind: 'enrol', challenge: challenge.challenge_token, setup });
      } catch (err) {
        if (err instanceof SuperAdminApiError && err.statusCode === 401) {
          setError(SIGN_IN_COPY.wrongPassword);
        } else {
          setError(err instanceof Error ? err.message : SIGN_IN_COPY.failed);
        }
      }
    });
  };

  const handleVerify = (e: React.FormEvent) => {
    e.preventDefault();
    if (step.kind !== 'verify') return;
    void run(async () => {
      try {
        const session = await verifyMfa(
          step.challenge,
          step.recovery ? { recovery_code: code.trim() } : { code: code.replace(/\s/g, '') },
        );
        if (session.recovery_codes_left !== undefined) {
          setStep({ kind: 'codes-left', session, left: session.recovery_codes_left });
          return;
        }
        await finish(session);
      } catch (err) {
        secondStepFailed(err, step.recovery ? SIGN_IN_COPY.wrongRecoveryCode : SIGN_IN_COPY.wrongCode);
      }
    });
  };

  const handleEnrolConfirm = (e: React.FormEvent) => {
    e.preventDefault();
    if (step.kind !== 'enrol') return;
    void run(async () => {
      try {
        const res = await confirmMfaEnrolment(step.challenge, code.replace(/\s/g, ''));
        setSaved(false);
        setCopied(false);
        setStep({ kind: 'codes', session: res, codes: res.recovery_codes });
      } catch (err) {
        secondStepFailed(err, SIGN_IN_COPY.wrongCode);
      }
    });
  };

  const handleContinue = () => {
    if (step.kind !== 'codes' && step.kind !== 'codes-left') return;
    void run(async () => {
      try {
        await finish(step.session);
      } catch (err) {
        setError(err instanceof Error ? err.message : SIGN_IN_COPY.failed);
      }
    });
  };

  const copyCodes = async (codes: string[]) => {
    try {
      await navigator.clipboard.writeText(codes.join('\n'));
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };

  const startAgain = () => {
    setStep({ kind: 'password' });
    setPassword('');
    setCode('');
    setError(null);
  };

  const isLoading = submitting || loading;
  const errorBox = error && <div className={styles.error} role="alert">{error}</div>;

  return (
    <div className={styles.page}>
      <div className={styles.bgGlow} />
      <div className={styles.layoutCentered}>
        <div className={styles.card}>
          <Logo size={56} className={styles.logoMark} />
          <div className={styles.logo}>{brand.name}</div>
          <p className={styles.tagline}>Platform Administration</p>

          {step.kind === 'password' && (
            <form onSubmit={handlePassword} className={styles.form}>
              <div className={styles.field}>
                <label htmlFor="email">Email</label>
                <input id="email" type="email" value={email} onChange={e => setEmail(e.target.value)} placeholder="admin@example.com" required autoComplete="email" />
              </div>

              <div className={styles.field}>
                <label htmlFor="password">Password</label>
                <PasswordInput id="password" value={password} onChange={e => setPassword(e.target.value)} placeholder="Enter password" required autoComplete="current-password" />
              </div>

              {errorBox}

              <button type="submit" className="btn-primary" disabled={isLoading} style={{ width: '100%' }}>
                {isLoading ? 'Please wait...' : 'Sign In as Admin'}
              </button>
            </form>
          )}

          {step.kind === 'verify' && (
            <form onSubmit={handleVerify} className={styles.form}>
              <h2 className={styles.stepTitle}>Two-step sign-in</h2>
              <p className={styles.stepText}>
                {step.recovery
                  ? 'Type one of the recovery codes you saved when you set up two-step sign-in.'
                  : 'Type the six-digit code from your authenticator app.'}
              </p>
              <div className={styles.field}>
                <label htmlFor="mfa-code">{step.recovery ? 'Recovery code' : 'Code'}</label>
                {step.recovery ? (
                  <input
                    id="mfa-code" value={code} onChange={e => setCode(e.target.value)}
                    placeholder="XXXX-XXXX-XXXX-XXXX" required autoComplete="off" autoFocus
                    spellCheck={false} className={styles.codeInput}
                  />
                ) : (
                  <input
                    id="mfa-code" value={code} onChange={e => setCode(e.target.value)}
                    placeholder="123456" required inputMode="numeric" autoComplete="one-time-code"
                    pattern="[0-9 ]{6,7}" maxLength={7} autoFocus className={styles.codeInput}
                  />
                )}
              </div>

              {errorBox}

              <button type="submit" className="btn-primary" disabled={isLoading} style={{ width: '100%' }}>
                {isLoading ? 'Please wait...' : 'Sign in'}
              </button>
              <div className={styles.links}>
                <button
                  type="button" className={styles.linkButton}
                  onClick={() => { setCode(''); setError(null); setStep({ ...step, recovery: !step.recovery }); }}
                >
                  {step.recovery ? 'Use a code from my app' : 'Use a recovery code'}
                </button>
                <button type="button" className={styles.linkButton} onClick={startAgain}>Start again</button>
              </div>
            </form>
          )}

          {step.kind === 'enrol' && (
            <form onSubmit={handleEnrolConfirm} className={styles.form}>
              <h2 className={styles.stepTitle}>Set up two-step sign-in</h2>
              <p className={styles.stepText}>
                Every admin signs in with a password and a code from an authenticator app on their
                phone. Set yours up now.
              </p>
              <ol className={styles.stepList}>
                <li>Open an authenticator app on your phone (Google Authenticator, Microsoft Authenticator, 1Password or similar).</li>
                <li>Scan this QR code, or type the key below into the app.</li>
                <li>Type the six-digit code the app shows.</li>
              </ol>
              <div className={styles.qr}>
                <MfaQrCode value={step.setup.otpauth_uri} />
              </div>
              <div className={styles.field}>
                <label htmlFor="mfa-secret">Key</label>
                <code id="mfa-secret" className={styles.secret} data-testid="mfa-secret">
                  {step.setup.secret.replace(/(.{4})(?=.)/g, '$1 ')}
                </code>
              </div>
              <div className={styles.field}>
                <label htmlFor="mfa-code">Code</label>
                <input
                  id="mfa-code" value={code} onChange={e => setCode(e.target.value)}
                  placeholder="123456" required inputMode="numeric" autoComplete="one-time-code"
                  pattern="[0-9 ]{6,7}" maxLength={7} className={styles.codeInput}
                />
              </div>

              {errorBox}

              <button type="submit" className="btn-primary" disabled={isLoading} style={{ width: '100%' }}>
                {isLoading ? 'Please wait...' : 'Turn on two-step sign-in'}
              </button>
              <div className={styles.links}>
                <button type="button" className={styles.linkButton} onClick={startAgain}>Start again</button>
              </div>
            </form>
          )}

          {step.kind === 'codes' && (
            <div className={styles.form}>
              <h2 className={styles.stepTitle}>Save your recovery codes</h2>
              <p className={styles.stepText}>
                If you lose your phone, sign in with one of these codes instead of a code from the
                app. Each code works once. Keep them somewhere safe, such as a password manager:
                they are shown only now.
              </p>
              <ul className={styles.codes} aria-label="Recovery codes">
                {step.codes.map(c => <li key={c}>{c}</li>)}
              </ul>
              <button type="button" className="btn-secondary" onClick={() => void copyCodes(step.codes)}>
                {copied ? 'Copied' : 'Copy codes'}
              </button>
              <label className={styles.check}>
                <input type="checkbox" checked={saved} onChange={e => setSaved(e.target.checked)} />
                I have saved these codes somewhere safe
              </label>

              {errorBox}

              <button type="button" className="btn-primary" disabled={!saved || isLoading} onClick={handleContinue} style={{ width: '100%' }}>
                {isLoading ? 'Please wait...' : 'Continue'}
              </button>
            </div>
          )}

          {step.kind === 'codes-left' && (
            <div className={styles.form}>
              <h2 className={styles.stepTitle}>You used a recovery code</h2>
              <p className={styles.stepText}>
                {step.left === 0
                  ? 'You have no recovery codes left.'
                  : `You have ${step.left} recovery ${step.left === 1 ? 'code' : 'codes'} left.`}
                {' '}If you have lost your authenticator app, ask another admin to reset your
                two-step sign-in: you will set it up again, with new codes, at your next sign-in.
              </p>

              {errorBox}

              <button type="button" className="btn-primary" disabled={isLoading} onClick={handleContinue} style={{ width: '100%' }}>
                {isLoading ? 'Please wait...' : 'Continue'}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
