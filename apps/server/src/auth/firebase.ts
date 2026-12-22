import type { AppConfig } from '../config/schema.js';
import { createChildLogger } from '@magick-agency/observability';
import { FIREBASE_EMULATOR_IN_PRODUCTION_MESSAGE } from '../config/blocks/platform.js';

const log = createChildLogger({ component: 'firebase' });

// firebase-admin types
let firebaseApp: any = null;
let firebaseAuth: any = null;

export interface DecodedFirebaseToken {
  uid: string;
  email?: string;
  name?: string;
  picture?: string;
  email_verified?: boolean;
  /**
   * When the person signed in (seconds since the epoch, Firebase's `auth_time` claim): unchanged by
   * the SDK's hourly token refresh, so it measures the sign-in, not the token. The session rules
   * read it (SEC23, SEC24). Absent only on a token that does not carry it.
   */
  auth_time?: number;
  /**
   * The number on the Firebase account, E.164. On its own it proves nothing: it may merely be linked
   * to an email or Google account. Read it through `provenPhoneNumber` (`session-phone.ts`), never
   * directly (docs/mobile-number-sign-in.md MN4).
   */
  phone_number?: string;
  /** How this sign-in was made (`firebase.sign_in_provider`: `phone`, `password`, `google.com`, ...). */
  sign_in_provider?: string;
}

/**
 * SEC20: refuse to run with the Auth emulator switch in production. firebase-admin reads
 * `FIREBASE_AUTH_EMULATOR_HOST` from `process.env` itself and then verifies NO signature, so the
 * config check (`sessions` in `config/blocks/platform.ts`) is repeated here against the environment
 * as it stands when Firebase is initialised: a variable set after the config was parsed is caught
 * too. Throws, which fails the platform plugin and so the boot.
 */
export function assertNoAuthEmulatorInProduction(
  nodeEnv: string | undefined,
  env: Record<string, string | undefined> = process.env,
): void {
  const host = env['FIREBASE_AUTH_EMULATOR_HOST'];
  if (nodeEnv === 'production' && host !== undefined && host.trim() !== '') {
    throw new Error(FIREBASE_EMULATOR_IN_PRODUCTION_MESSAGE);
  }
}

/*
 * `config.firebase` is optional in the platform config block (see
 * `config/blocks/platform.ts`), so a missing block leaves Firebase uninitialised
 * and every `verifyIdToken` throws — the session middleware maps that to 401,
 * i.e. fail closed. `startPlatform` refuses to boot in production without the
 * block.
 *
 * No service account: the only Admin call is `verifyIdToken` without the
 * revocation check, which verifies the signature against Google's public keys
 * (fetched unauthenticated) and the audience against the project id. A future
 * call that needs Google API access (user lookup, revocation) needs a
 * credential added back here.
 */
export async function initFirebase(config: AppConfig): Promise<void> {
  assertNoAuthEmulatorInProduction(config.server.env);
  const firebase = config.firebase;
  if (!firebase) {
    log.warn('Firebase not configured (FIREBASE_PROJECT_ID unset): every ID-token verification will fail closed');
    return;
  }
  const { initializeApp, getApps } = await import('firebase-admin/app');
  const { getAuth } = await import('firebase-admin/auth');

  if (getApps().length > 0) {
    firebaseApp = getApps()[0];
    firebaseAuth = getAuth(firebaseApp);
    return;
  }

  firebaseApp = initializeApp({ projectId: firebase.projectId });
  firebaseAuth = getAuth(firebaseApp);
  log.info({ projectId: firebase.projectId }, 'Firebase Admin initialized');
}

export async function verifyIdToken(idToken: string): Promise<DecodedFirebaseToken> {
  if (!firebaseAuth) throw new Error('Firebase not initialized. Call initFirebase first.');

  const decoded = await firebaseAuth.verifyIdToken(idToken);
  return {
    uid: decoded.uid,
    email: decoded.email,
    name: decoded.name,
    picture: decoded.picture,
    email_verified: decoded.email_verified,
    ...(typeof decoded.auth_time === 'number' ? { auth_time: decoded.auth_time } : {}),
    ...(typeof decoded.phone_number === 'string' ? { phone_number: decoded.phone_number } : {}),
    ...(typeof decoded.firebase?.sign_in_provider === 'string'
      ? { sign_in_provider: decoded.firebase.sign_in_provider }
      : {}),
  };
}
