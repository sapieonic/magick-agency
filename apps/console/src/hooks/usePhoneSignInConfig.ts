import { useEffect, useState } from 'react';
import type { PhoneSignInConfig } from '@magick-agency/contracts/api/platform/client-config';
import { getClientConfig } from '../api/clientConfig';

/**
 * Whether a mobile number may be used to sign in and be invited, and to which countries (MN9).
 * `null` until the answer is in, and for good when it is off, absent (an older server) or could not
 * be read: the option is then simply not offered, and nothing waits for it.
 */
export function usePhoneSignInConfig(): PhoneSignInConfig | null {
  const [config, setConfig] = useState<PhoneSignInConfig | null>(null);

  useEffect(() => {
    const request = new AbortController();
    getClientConfig(request.signal)
      .then(({ phone_sign_in: phone }) => {
        if (!request.signal.aborted && phone?.enabled && phone.calling_codes.length > 0) setConfig(phone);
      })
      .catch(() => { /* Not offered. */ });
    return () => request.abort();
  }, []);

  return config;
}
