import { useEffect, useState } from 'react';
import type { PhoneSignInConfig } from '@magick-agency/contracts/api/platform/client-config';
import { getClientConfig } from '../api/clientConfig';

/** The wait after each failed read, as in the mobile app; the last one repeats. */
const RETRY_AFTER_SECONDS = [3, 6, 12, 30];

const OFF: PhoneSignInConfig = { enabled: false, calling_codes: [] };

/**
 * Whether a mobile number may be used to sign in and be invited, and to which countries (MN9).
 * `null` until the answer is in, and for good when it is off or absent (an older server): the option
 * is then simply not offered, and nothing waits for it.
 */
export function usePhoneSignInConfig(): PhoneSignInConfig | null {
  const answer = usePhoneSignInAnswer();
  return answer?.enabled ? answer : null;
}

/**
 * The same, for a page that must tell "off" (`enabled: false`) from "not known yet" (`null`). A
 * failed read is tried again while mounted.
 */
export function usePhoneSignInAnswer(): PhoneSignInConfig | null {
  const [config, setConfig] = useState<PhoneSignInConfig | null>(null);

  useEffect(() => {
    const request = new AbortController();
    let retry: ReturnType<typeof setTimeout> | undefined;
    const read = (failures: number) => {
      getClientConfig(request.signal)
        .then(({ phone_sign_in: phone }) => {
          if (!request.signal.aborted) setConfig(phone?.enabled && phone.calling_codes.length > 0 ? phone : OFF);
        })
        .catch(() => {
          if (request.signal.aborted) return;
          const seconds = RETRY_AFTER_SECONDS[Math.min(failures, RETRY_AFTER_SECONDS.length - 1)]!;
          retry = setTimeout(() => read(failures + 1), seconds * 1000);
        });
    };
    read(0);
    return () => {
      request.abort();
      clearTimeout(retry);
    };
  }, []);

  return config;
}
