import { useCallback, useEffect, useRef, useState } from 'react';
import {
  getAuth,
  RecaptchaVerifier,
  signInWithPhoneNumber,
  type ConfirmationResult,
  type UserCredential,
} from 'firebase/auth';
import { parseSignInNumber, signInNumberLast4 } from '@magick-agency/domain/sign-in-number';
import { phoneAuthCode, phoneAuthMessage, SEND_TIMED_OUT } from './phoneAuthErrors';

/** How long "Send again" waits after a code is sent. */
export const RESEND_AFTER_SECONDS = 30;
export const CODE_LENGTH = 6;
/**
 * When a send is given up. Firebase waits for reCAPTCHA for ever, and somebody who closes its picture
 * test never answers it.
 */
export const SEND_TIMEOUT_MS = 60_000;

export interface PhoneCodeOptions {
  /** `phone_sign_in.calling_codes`; the first is the default country (MN9). */
  callingCodes: readonly string[];
  /** The ending of an invited number: any other number is stopped before a code is sent (MN5). */
  expectedLast4?: string | null;
  /**
   * The person entered a code. `confirm` checks it with Firebase and gives the credential.
   * Reject with Firebase's own error to have it shown under the code; the page shows whatever its
   * own request said.
   */
  onCode: (confirm: () => Promise<UserCredential>) => Promise<void>;
}

/** `sending`, or a refusal once it has taken too long; what it answers after that is dropped. */
function inTime<T>(sending: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error('The send did not answer'), { code: SEND_TIMED_OUT })), SEND_TIMEOUT_MS);
  });
  return Promise.race([sending, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Signing in with a mobile number: number, then the code Firebase texts to it
 * (docs/mobile-number-sign-in.md §4). Holds the invisible reCAPTCHA that Firebase needs, made once
 * at the first send, thrown away after an error and on unmount.
 */
export function usePhoneCode({ callingCodes, expectedLast4 = null, onCode }: PhoneCodeOptions) {
  const [picked, setPicked] = useState<string | null>(null);
  const callingCode = picked ?? callingCodes[0] ?? '';
  const [number, setNumberText] = useState('');
  const [code, setCodeText] = useState('');
  const [sentTo, setSentTo] = useState<{ e164: string; formatted: string } | null>(null);
  const [busy, setBusy] = useState<'sending' | 'checking' | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** How many codes this visit was sent, so a screen can say "sent again". */
  const [sentCount, setSentCount] = useState(0);
  const [secondsLeft, setSecondsLeft] = useState(0);

  const confirmation = useRef<ConfirmationResult | null>(null);
  const verifier = useRef<RecaptchaVerifier | null>(null);
  const recaptchaRef = useRef<HTMLDivElement>(null);
  // Refs, not `busy`: two presses in one tick both read the state of the render before.
  const working = useRef(false);
  const mounted = useRef(true);

  const dropVerifier = useCallback(() => {
    try {
      verifier.current?.clear();
    } catch { /* Never rendered: nothing to clear. */ }
    verifier.current = null;
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      dropVerifier();
    };
  }, [dropVerifier]);

  // Counts from the clock, so a phone that slept or a background tab catches up.
  useEffect(() => {
    if (sentCount === 0) return;
    const readyAt = Date.now() + RESEND_AFTER_SECONDS * 1000;
    setSecondsLeft(RESEND_AFTER_SECONDS);
    const timer = setInterval(() => {
      const left = Math.max(0, Math.ceil((readyAt - Date.now()) / 1000));
      setSecondsLeft(left);
      if (left === 0) clearInterval(timer);
    }, 1000);
    return () => clearInterval(timer);
  }, [sentCount]);

  const send = useCallback(async (to: { e164: string; formatted: string }) => {
    if (working.current) return;
    working.current = true;
    setBusy('sending');
    setError(null);
    try {
      if (!verifier.current) {
        // A fresh element each time: reCAPTCHA refuses one it has already been drawn in.
        const slot = document.createElement('div');
        recaptchaRef.current!.replaceChildren(slot);
        verifier.current = new RecaptchaVerifier(getAuth(), slot, { size: 'invisible' });
      }
      const sent = await inTime(signInWithPhoneNumber(getAuth(), to.e164, verifier.current));
      if (!mounted.current) return;
      confirmation.current = sent;
      setSentTo(to);
      setCodeText('');
      setSentCount((n) => n + 1);
    } catch (err) {
      dropVerifier();
      if (mounted.current) setError(phoneAuthMessage(err, 'send'));
    } finally {
      working.current = false;
      if (mounted.current) setBusy(null);
    }
  }, [dropVerifier]);

  const sendCode = useCallback(() => {
    const parsed = parseSignInNumber(number, callingCode, callingCodes);
    if (!parsed.ok) {
      setError(parsed.message);
      return;
    }
    if (expectedLast4 && signInNumberLast4(parsed.e164) !== expectedLast4) {
      setError(`This invitation is for the number ending ${expectedLast4}. Enter that number.`);
      return;
    }
    void send(parsed);
  }, [number, callingCode, callingCodes, expectedLast4, send]);

  const check = useCallback(async (typed: string) => {
    if (typed.length !== CODE_LENGTH) {
      setError('Enter the 6-digit code from the SMS.');
      return;
    }
    const sent = confirmation.current;
    if (!sent || working.current) return;
    working.current = true;
    setBusy('checking');
    setError(null);
    try {
      await onCode(() => sent.confirm(typed));
    } catch (err) {
      if (!mounted.current) return;
      setError(phoneAuthMessage(err, 'check'));
      // A wrong or old code is of no more use; after a lost connection the same one still is.
      if (phoneAuthCode(err) !== 'auth/network-request-failed') setCodeText('');
    } finally {
      working.current = false;
      if (mounted.current) setBusy(null);
    }
  }, [onCode]);

  /** Typed, pasted or filled in from the SMS; a full code is sent by itself. */
  const setCode = useCallback((raw: string) => {
    const digits = raw.match(/\d{6}/)?.[0] ?? raw.replace(/\D/g, '').slice(0, CODE_LENGTH);
    setCodeText(digits);
    setError(null);
    if (digits.length === CODE_LENGTH && digits !== code) void check(digits);
  }, [check, code]);

  return {
    /** Put on an empty element that stays mounted through both steps. */
    recaptchaRef,
    step: sentTo ? ('code' as const) : ('number' as const),
    sentTo: sentTo?.formatted ?? null,
    callingCode,
    pickCallingCode: (value: string) => { setPicked(value); setError(null); },
    number,
    setNumber: (value: string) => { setNumberText(value); setError(null); },
    sendCode,
    code,
    setCode,
    submitCode: () => void check(code),
    busy,
    error,
    sentCount,
    /** Seconds until "Send again" may be pressed; 0 = now. */
    secondsLeft,
    sendAgain: () => { if (sentTo) void send(sentTo); },
    changeNumber: () => {
      confirmation.current = null;
      setSentTo(null);
      setSentCount(0);
      setError(null);
    },
  };
}
