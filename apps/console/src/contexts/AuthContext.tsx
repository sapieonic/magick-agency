import { createContext, useContext, useEffect, useState, useCallback, useMemo, useRef, type ReactNode } from 'react';
import { initializeApp } from 'firebase/app';
import {
  getAuth,
  onAuthStateChanged,
  signInWithEmailAndPassword,
  signInWithPopup,
  sendEmailVerification,
  sendPasswordResetEmail,
  GoogleAuthProvider,
  signOut,
  type User as FirebaseUser,
  type UserCredential,
} from 'firebase/auth';
import { initializeAppCheck, ReCaptchaEnterpriseProvider } from 'firebase/app-check';
import { FIREBASE_APPCHECK_SITE_KEY, FIREBASE_CONFIG } from '../config';
import { createSession, getMe } from '../api/auth';
import { sessionEndReason } from '../api/client';
import { resetAnalytics } from '../analytics/posthog';
import {
  markSessionStart, clearSessionStart, isSessionExpired,
  NEW_CODE_NEEDED_MESSAGE, SESSION_EXPIRED_MESSAGE, SESSION_SIGNED_OUT_MESSAGE, SESSION_TOO_OLD_MESSAGE,
  USE_EMAIL_MESSAGE, USE_PHONE_MESSAGE,
} from '../utils/session';
import { errorStatus } from '../utils/agencyErrors';
import { isLoginPath, sessionExpiredLoginUrl } from '../utils/returnPath';
import { clearAllLiveSessions } from '../utils/agencyLiveSession';
import { clearRecentCustomerSearches } from '../utils/customerSearchRecent';
import { browserStorage } from '../utils/browserStorage';
import { clearCustomerSearchAnswers } from '../utils/customerHistoryStore';
import { resetSearchCampaignsCache } from '../hooks/useSearchCampaigns';
import { resetCampaignTabBadges } from '../hooks/useCampaignTabBadges';
import { resetHomeAcks } from '../hooks/useHomeAcks';
import { clearRecentCampaigns } from '../utils/recentCampaigns';
import { claimNoteKeysFor, clearAllNoteKeys } from '../utils/agencyNotes';
import { isJoinInProgress, isThisTabsJoin } from '../utils/inviteJoin';
import type {
  User, Tenant, Membership, PendingPhoneInvitation, SessionResponse, SessionRefusalCode,
} from '../types/auth';
import { pendingInvitationsFrom, sessionRefusalCode } from '../utils/sessionRefusal';
import type { AgencyAccountSettingsMap } from '@magick-agency/contracts/api/platform/settings';
import type { TenantAccessView } from '@magick-agency/contracts/api/platform/tenant-access';
import { useInviteJoin, useInviteCredentialFlow } from './authInvite';
import type { InviteCredentialRequest, InviteCredential } from './authInvite';
import { useSessionWatchdog } from './useSessionWatchdog';

/**
 * What one person's session left in this tab, cleared on every sign-out. Sign-out is in place
 * (`setState(SIGNED_OUT)`), not a page load, so module stores outlive it and the next person to
 * sign in here would inherit them:
 *
 * - customer history's numbers (`docs/customer-history.md` §5): the recent searches on this
 *   device and the answers held in memory. A phone number is personal data, and on a shared
 *   machine the next person must not inherit the last one's;
 * - search's campaign list (`useSearchCampaigns`) and the campaign bar's badge counts
 *   (`useCampaignTabBadges`), each kept for up to a minute per account;
 * - search's recent campaigns on this device (`utils/recentCampaigns.ts`);
 * - the agent's draft call notes kept on this device as the autosave's failure buffer
 *   (`agency.notes.<attemptId>`, `utils/agencyNotes.ts`; docs/security.md SEC67). A different
 *   person signing in clears them too (`claimNoteKeysFor` in `adoptSession`).
 */
function clearSignedInStores(): void {
  clearRecentCustomerSearches(browserStorage());
  clearCustomerSearchAnswers();
  resetSearchCampaignsCache();
  resetCampaignTabBadges();
  clearRecentCampaigns(browserStorage());
  resetHomeAcks();
  clearAllNoteKeys(browserStorage());
}

// The invite types are part of this context's API; they live with the flow.
export type { InviteCredentialRequest, InviteCredential } from './authInvite';

/**
 * Notes on this provider's state:
 *
 *  1. `settings`. The session payload carries the per-account settings map
 *     (`SessionResponse.settings`, keyed by account id);
 *     `GovernanceContext` derives its capability map from it.
 *  2. There is no `defaultAccount`, `isNew` or `needsPhone` state, nor
 *     `signUpEmail`, `updatePhone` or a `magick-pending-phone` stash. Those
 *     belong to session path 4 — a brand-new user provisioned a tenant, a pooled
 *     number and signup credits — and agency REFUSES path 4 with 403
 *     `no_membership`. There is no self-serve sign-up.
 *  3. `sessionRefusal`: When `POST /auth/session` answers 403 with a
 *     {@link SessionRefusalCode}, the code is kept on the state, so the sign-in
 *     door can show "we don't recognise that account" — including after a reload,
 *     when the refusal came from the listener rather than a button press — and
 *     never a sign-up. See `utils/sessionRefusal.ts`.
 *  4. Sign-out clears no concurrency-limits cache: there is no AI broadcast
 *     composer "Simultaneous calls" field to feed.
 */


/**
 * Firebase is initialized LAZILY, not at module load.
 *
 * `getAuth()` throws `auth/invalid-api-key` when the VITE_FIREBASE_* vars are
 * absent — which is the case in CI, where no `.env` exists. Because this module
 * ran its initialization as a side effect of being imported, any test that
 * merely pulled in a component transitively reaching AuthContext died at import
 * time, before a single assertion ran. Tests "protected" themselves by mocking
 * whichever context happened to sit on that path, so adding an unrelated import
 * to a page could break test files that never referenced auth at all.
 *
 * Deferring to first use keeps the failure where it belongs: a component that
 * actually needs auth. Vite statically replaces import.meta.env at build time,
 * so real builds are unaffected.
 */
let cachedAuth: ReturnType<typeof getAuth> | null = null;
let cachedGoogleProvider: GoogleAuthProvider | null = null;

function getFirebaseAuth(): ReturnType<typeof getAuth> {
  if (!cachedAuth) {
    const app = initializeApp(FIREBASE_CONFIG);
    // App Check, only where the build has a key (docs/mobile-number-sign-in.md §5). Before
    // `getAuth`, so the first call Auth makes already carries the token.
    if (FIREBASE_APPCHECK_SITE_KEY) {
      initializeAppCheck(app, {
        provider: new ReCaptchaEnterpriseProvider(FIREBASE_APPCHECK_SITE_KEY),
        isTokenAutoRefreshEnabled: true,
      });
    }
    cachedAuth = getAuth(app);
  }
  return cachedAuth;
}

function getGoogleProvider(): GoogleAuthProvider {
  if (!cachedGoogleProvider) cachedGoogleProvider = new GoogleAuthProvider();
  return cachedGoogleProvider;
}

interface AuthState {
  firebaseUser: FirebaseUser | null;
  user: User | null;
  tenants: Tenant[];
  memberships: Membership[];
  loading: boolean;
  error: string | null;
  /** True when a Firebase email/password user has not yet verified their email */
  pendingEmailVerification: boolean;
  /** Per-account settings for every account the memberships reach, keyed by account id. */
  settings: AgencyAccountSettingsMap;
  /**
   * The account hold of every held tenant the memberships reach, keyed by tenant id; `{}` when
   * none is held (`SessionResponse.access`, docs/tenant-access.md TA14). `TenantAccessContext`
   * reads the current tenant's. A new object on every session read, so its identity says a read
   * landed.
   */
  access: Record<string, TenantAccessView>;
  /** Why the last `POST /auth/session` was refused (403), or `null`. */
  sessionRefusal: SessionRefusalCode | null;
  /** Who invited this number, while `sessionRefusal` is `invite_pending` (MN6); else empty. */
  pendingInvitations: PendingPhoneInvitation[];
  /** Signed in, but every seat this person has is paused (MN12): there is no workspace to open. */
  accessPaused: boolean;
  /**
   * The server ended the sign-in of a proved number: only a new code opens a session. True until one
   * does, so the form that asks for it stays while the code is checked.
   */
  newCodeNeeded: boolean;
}

interface AuthContextValue extends AuthState {
  signInEmail: (email: string, password: string) => Promise<SessionResponse | null>;
  signInGoogle: (phoneNumber?: string) => Promise<SessionResponse>;
  /**
   * Sign in with a mobile number (MN4): `confirm` hands the SMS code to Firebase, and the session
   * is opened on the credential it gives. A refusal of the CODE rejects and changes nothing here;
   * a refusal of the SESSION also lands on the state (`sessionRefusal`, `pendingInvitations`,
   * `error`) beside the `firebaseUser` that proved the number. `loading` is never set, so the page
   * keeps its code step on screen.
   */
  signInPhone: (confirm: () => Promise<UserCredential>) => Promise<SessionResponse>;
  /**
   * Ask for the session again for the number already proved: after a failure that was not the
   * code's (a code works once), or with `accept` to take the invitations of a `invite_pending`
   * refusal (MN6).
   */
  openPhoneSession: (options?: { accept?: boolean }) => Promise<SessionResponse>;
  logout: () => Promise<void>;
  /**
   * Re-reads the session (`GET /auth/me`); never throws. False when the read failed. An answer that
   * lands after the person who asked signed out is dropped.
   */
  refreshSession: () => Promise<boolean>;
  resendVerificationEmail: () => Promise<void>;
  resetPassword: (email: string) => Promise<void>;
  /** Call after the user verifies their email to sync session with backend */
  completeEmailVerification: () => Promise<SessionResponse>;
  /**
   * Produce a Firebase credential for an invited agent WITHOUT creating a
   * platform session from it. The invite claim is what creates the session.
   */
  establishInviteCredential: (request: InviteCredentialRequest) => Promise<InviteCredential>;
  /**
   * Exchange a single-use invite token for a session. The Firebase id token is
   * minted inside, at claim time — see the implementation for why it is not a
   * parameter.
   */
  claimInvite: (token: string) => Promise<SessionResponse>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

/** Whether this sign-in was made with an SMS code, whatever else is linked to the Firebase account. */
async function signedInByCode(fbUser: FirebaseUser): Promise<boolean> {
  return Boolean(fbUser.phoneNumber) && (await fbUser.getIdTokenResult()).signInProvider === 'phone';
}

/**
 * The state of nobody being signed in: settled, with nothing to report.
 *
 * One value rather than the five identical literals it replaces. They were
 * identical by intention rather than by construction, which is how a field added
 * to {@link AuthState} gets into four of the five resets and leaves the fifth
 * holding a stale value from the session that just ended.
 *
 * Never mutated — every `setState` here replaces the state object rather than
 * editing it, and the updater form always builds a new one.
 */
const SIGNED_OUT: AuthState = {
  firebaseUser: null,
  user: null,
  tenants: [],
  memberships: [],
  loading: false,
  error: null,
  pendingEmailVerification: false,
  settings: {},
  access: {},
  sessionRefusal: null,
  pendingInvitations: [],
  accessPaused: false,
  newCodeNeeded: false,
};

/** The state of being signed in on a session answer. */
function signedIn(firebaseUser: FirebaseUser, session: SessionResponse): AuthState {
  return {
    ...SIGNED_OUT,
    firebaseUser,
    user: session.user,
    tenants: session.tenants,
    memberships: session.memberships,
    settings: session.settings ?? {},
    access: session.access ?? {},
    accessPaused: session.access_paused === true,
  };
}

/**
 * What a session request refused 401 leaves, or null for any other failure. `apiFetch` has already
 * signed Firebase out, so to keep the person here would offer them actions that can no longer work.
 */
function endedSignIn(err: unknown, byPhone: boolean): AuthState | null {
  if (errorStatus(err) !== 401) return null;
  const reason = sessionEndReason((err as { details?: unknown }).details);
  // The way they used is refused for good, so the page must not offer it again.
  if (reason === 'use_phone') return { ...SIGNED_OUT, error: USE_PHONE_MESSAGE, newCodeNeeded: true };
  if (reason === 'use_email') return { ...SIGNED_OUT, error: USE_EMAIL_MESSAGE };
  const error = byPhone
    ? NEW_CODE_NEEDED_MESSAGE
    : reason === 'too_old' ? SESSION_TOO_OLD_MESSAGE : SESSION_SIGNED_OUT_MESSAGE;
  return { ...SIGNED_OUT, error, newCodeNeeded: byPhone };
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<AuthState>({ ...SIGNED_OUT, loading: true });

  // Flag to prevent onAuthStateChanged from racing with manual signUp/signIn calls
  const manualAuthInProgress = useRef(false);

  // The invite join's two halves of suppression and the one way to end it.
  // See `authInvite.ts`.
  const { holdsInviteCredential, endJoin } = useInviteJoin();

  /**
   * Take a session answer and BECOME signed in on it: stamp the clock, replace
   * the whole auth state.
   *
   * Extracted out of `syncSession` when `claimInvite` arrived, rather than
   * copied into it. Both produce the identical `SessionResponse` — the server answers
   * `POST /invites/:token/claim` with `POST /auth/session`'s body, byte for byte,
   * which is its contract and not a coincidence — and the thing that must not
   * diverge is what "signed in" MEANS here. There is exactly one other copy of
   * this block, in `completeEmailVerification`, and it is already the reason the
   * governance map and the session clock have to be re-checked in three places
   * whenever the session shape moves; a third copy for the invite path would have
   * made every such change a four-file change with one of them easy to miss.
   *
   * PostHog identification is deliberately NOT done here and is not missing:
   * `usePostHogIdentify` derives it from this state inside whichever shell mounts,
   * so adopting the state identically is the whole of what this owes analytics.
   */
  const adoptSession = useCallback((fbUser: FirebaseUser, session: SessionResponse): void => {
    /*
      A real session exists, so no join is in progress — whichever path got here.
      Ended BEFORE the state update, so no ordering of that update and a listener
      call can observe a signed-in session with the invite suppression still
      standing. Placed here rather than only in `claimInvite` because the marker
      must not outlive its cause on ANY path: a visitor whose invite attempt
      failed and who then signed in the ordinary way in the same tab would
      otherwise be signed out again by their next reload, for a reason they could
      not see. See `utils/inviteJoin.ts`.
    */
    endJoin();
    // Another person's draft notes on this device go before this one's session starts (SEC67).
    claimNoteKeysFor(browserStorage(), session.user.id);
    // Stamp the session start (idempotent — reloads keep the original clock).
    markSessionStart();
    setState(signedIn(fbUser, session));
  }, [endJoin]);

  const syncSession = useCallback(async (fbUser: FirebaseUser, phoneNumber?: string): Promise<SessionResponse> => {
    const idToken = await fbUser.getIdToken();
    const session = await createSession(idToken, phoneNumber);
    adoptSession(fbUser, session);
    return session;
  }, [adoptSession]);

  // Force a re-login by clearing the session and signing out of Firebase.
  // Surfaces a friendly "session expired" message on the login screen.
  const expireSession = useCallback(async () => {
    clearSessionStart();
    await signOut(getFirebaseAuth());
    /*
      Whatever else this is, it is not a join in progress any more — but only once
      the credential is actually gone. `signOut` rejects on a network blip and
      `browserLocalPersistence` keeps the user, so a marker cleared before it
      would leave a live credential with nothing in front of it. See
      `clearJoinInProgress`'s ordering note.
    */
    endJoin();
    resetAnalytics();
    clearAllLiveSessions();
    clearSignedInStores();
    setState({ ...SIGNED_OUT, error: SESSION_EXPIRED_MESSAGE });
    // Redirect to login so the expiry message renders deterministically via the
    // URL. The in-context `error` above is unreliable on this path: signOut()
    // triggers onAuthStateChanged(null), whose handler resets `error` to null
    // and can race ahead of this setState. Guard against loops on EITHER sign-in
    // page — `isLoginPath` rather than `startsWith('/login')`, since the agency
    // door does not share that prefix. See `utils/returnPath`.
    if (typeof window !== 'undefined' && !isLoginPath(window.location.pathname)) {
      // Carries where they were — see `sessionExpiredLoginUrl`.
      window.location.href = sessionExpiredLoginUrl();
    }
  }, [endJoin]);

  const {
    discardInviteCredential,
    suppressForeignJoin,
    establishInviteCredential,
    claimInvite,
  } = useInviteCredentialFlow({
    getFirebaseAuth,
    getGoogleProvider,
    manualAuthInProgress,
    holdsInviteCredential,
    endJoin,
    adoptSession,
    setState,
    signedOut: SIGNED_OUT,
  });

  useEffect(() => {
    const unsubscribe = onAuthStateChanged(getFirebaseAuth(), async (fbUser) => {
      if (fbUser) {
        // Skip if a manual auth operation (signUp/signIn) is handling the session sync.
        if (manualAuthInProgress.current) return;

        /*
          An invite credential this page life established, and is still going to
          claim with. `manualAuthInProgress` covers only the credential CALL, and
          Firebase notifies more than once around it — the persistence write, the
          id-token confirmation, a StrictMode or HMR re-subscribe — so by the
          second notification that flag is back to `false` while the page is still
          sitting on its mismatch confirmation waiting for a human.

          The answer here is `return` and nothing else. Not a sync, which is the
          stray tenant; and not a sign-out, which destroys the credential the page
          is about to claim with and answers the visitor with "No authenticated
          user" on a path where nothing had gone wrong. Consuming the credential
          belongs to a page life that is OVER — the branch below.
        */
        if (holdsInviteCredential.current) return;

        /*
          The half of the suppression a ref cannot provide: a PAGE LOAD, or
          another tab. Firebase persists the credential in `localStorage` and
          shares it across the origin, so a reload on the invite page's mismatch
          confirmation — and equally any other tab the visitor has open — reached
          the sync below with the ref born `false`, and provisioned the stray
          tenant this whole flow removes, permanently binding the visitor's Google
          uid to it.

          Which of the two it is decides what may be done about it. The tab that
          started the join has lost the page that would have claimed, so the
          credential is orphaned and is dropped. Any other tab may only suppress:
          the join may still be live on screen somewhere, and signing out from
          here would kill it. See `utils/inviteJoin.ts`.

          Checked BEFORE the session-cap branch because it is the more specific
          fact and its answer is not "your session expired": there is no session,
          and `expireSession` would navigate away from the token URL.
        */
        if (isJoinInProgress()) {
          if (isThisTabsJoin()) await discardInviteCredential();
          else suppressForeignJoin();
          return;
        }

        // Enforce the 6-hour absolute session cap: if a persisted session has
        // aged out, sign out instead of silently re-syncing on reload.
        if (isSessionExpired()) {
          await expireSession();
          return;
        }

        try {
          // Email/password users must verify their email before accessing the app.
          // Google users are always verified, and a sign-in by code is judged by the server alone:
          // its account may carry a former holder's password (docs/mobile-number-sign-in.md MN18).
          const isEmailProvider = fbUser.providerData.some(p => p.providerId === 'password');
          if (isEmailProvider && !fbUser.emailVerified && !(await signedInByCode(fbUser))) {
            setState(prev => ({
              ...prev,
              firebaseUser: fbUser,
              pendingEmailVerification: true,
              loading: false,
              error: null,
            }));
            return;
          }
          await syncSession(fbUser);
        } catch (err) {
          const ended = endedSignIn(err, Boolean(fbUser.phoneNumber));
          setState(prev => ended ?? ({
            ...prev,
            firebaseUser: fbUser,
            loading: false,
            error: err instanceof Error ? err.message : 'Session sync failed',
            sessionRefusal: sessionRefusalCode(err),
            pendingInvitations: pendingInvitationsFrom(err),
          }));
        }
      } else {
        clearAllLiveSessions();
        clearSignedInStores();
        setState(SIGNED_OUT);
      }
    });
    return unsubscribe;
  }, [syncSession, expireSession, discardInviteCredential, suppressForeignJoin]);

  // Watchdog: while signed in, check the 6-hour cap periodically and on tab
  // focus, so an idle open tab is logged out promptly once the session ages out.
  useSessionWatchdog(state.firebaseUser, expireSession);

  const signInEmail = useCallback(async (email: string, password: string) => {
    setState(prev => ({ ...prev, loading: true, error: null }));
    manualAuthInProgress.current = true;
    // Clear any prior session clock so this sign-in stamps a fresh 6h window
    // (guards against a user switch without an explicit logout in between).
    clearSessionStart();
    try {
      const cred = await signInWithEmailAndPassword(getFirebaseAuth(), email, password);

      // Block unverified email users
      if (!cred.user.emailVerified) {
        await sendEmailVerification(cred.user);
        setState(prev => ({
          ...prev,
          firebaseUser: cred.user,
          pendingEmailVerification: true,
          loading: false,
          error: null,
        }));
        return null;
      }

      return await syncSession(cred.user);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Sign in failed';
      setState(prev => ({ ...prev, loading: false, error: msg, sessionRefusal: sessionRefusalCode(err) }));
      throw err;
    } finally {
      manualAuthInProgress.current = false;
    }
  }, [syncSession]);

  const signInGoogle = useCallback(async (phoneNumber?: string) => {
    setState(prev => ({ ...prev, loading: true, error: null }));
    manualAuthInProgress.current = true;
    clearSessionStart();
    try {
      const cred = await signInWithPopup(getFirebaseAuth(), getGoogleProvider());
      return await syncSession(cred.user, phoneNumber);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Google sign in failed';
      setState(prev => ({ ...prev, loading: false, error: msg, sessionRefusal: sessionRefusalCode(err) }));
      throw err;
    } finally {
      manualAuthInProgress.current = false;
    }
  }, [syncSession]);

  /** Open the session of a proved number, publishing a refusal on the state (MN6). */
  const openSessionFor = useCallback(async (fbUser: FirebaseUser, accept: boolean) => {
    clearSessionStart();
    try {
      const session = await createSession(await fbUser.getIdToken(), undefined, { acceptInvitations: accept });
      adoptSession(fbUser, session);
      return session;
    } catch (err) {
      const refusal = sessionRefusalCode(err);
      const ended = endedSignIn(err, true);
      setState(prev => ended ?? ({
        ...prev,
        firebaseUser: fbUser,
        error: err instanceof Error ? err.message : 'Sign in failed',
        // A request that never got an answer does not change the last one.
        ...(refusal && { sessionRefusal: refusal, pendingInvitations: pendingInvitationsFrom(err) }),
      }));
      throw err;
    }
  }, [adoptSession]);

  const signInPhone = useCallback(async (confirm: () => Promise<UserCredential>) => {
    setState(prev => ({ ...prev, error: null, sessionRefusal: null, pendingInvitations: [] }));
    manualAuthInProgress.current = true;
    try {
      const cred = await confirm();
      return await openSessionFor(cred.user, false);
    } finally {
      manualAuthInProgress.current = false;
    }
  }, [openSessionFor]);

  const openPhoneSession = useCallback(async ({ accept = false }: { accept?: boolean } = {}) => {
    const fbUser = getFirebaseAuth().currentUser;
    if (!fbUser) throw new Error('No authenticated user');
    return openSessionFor(fbUser, accept);
  }, [openSessionFor]);

  const resetPassword = useCallback(async (email: string) => {
    await sendPasswordResetEmail(getFirebaseAuth(), email);
  }, []);

  const completeEmailVerification = useCallback(async () => {
    const fbUser = getFirebaseAuth().currentUser;
    if (!fbUser) throw new Error('No authenticated user');
    await fbUser.reload();
    const refreshed = getAuth().currentUser;
    if (!refreshed?.emailVerified) throw new Error('Email not verified yet');
    // Force a fresh token so the backend sees emailVerified: true
    const idToken = await refreshed.getIdToken(true);
    const session = await createSession(idToken);
    // Fresh sign-in path: stamp a new 6h window from scratch.
    clearSessionStart();
    markSessionStart();
    // The one session-adoption block that does not go through `adoptSession`, so
    // it repeats its invariant: a real session means no join is in progress.
    endJoin();
    setState(signedIn(refreshed, session));
    return session;
  }, [endJoin]);

  const resendVerificationEmail = useCallback(async () => {
    const fbUser = getFirebaseAuth().currentUser;
    if (fbUser && !fbUser.emailVerified) {
      await sendEmailVerification(fbUser);
    }
  }, []);

  const logout = useCallback(async () => {
    clearSessionStart();
    await signOut(getFirebaseAuth());
    /*
      Also the invite page's escape hatches: declining the address mismatch and
      leaving the page mid-join both sign out through here, and each must leave
      the tab in a state where the NEXT page load is an ordinary one. A marker
      left behind would sign the visitor out once more, for no reason they could
      see.

      AFTER the sign-out, and not before it, which is the whole of the fix here.
      `signOut` rejects on `auth/network-request-failed` and
      `browserLocalPersistence` keeps the user, so clearing first left a live
      invite credential with nothing in front of it — and the next
      `onAuthStateChanged`, in this tab or another, synced it into the stray
      tenant. This ordering makes the failure safe instead: the marker stands, the
      rejection propagates to the caller, and the credential stays suppressed
      until something manages to drop it.
    */
    endJoin();
    resetAnalytics();
    clearAllLiveSessions();
    clearSignedInStores();
    setState(SIGNED_OUT);
  }, [endJoin]);

  // Who a session read started for: read when it lands, so a sign-out (or another person signing
  // in) while it was out is not undone by it.
  const userIdRef = useRef<string | null>(null);
  userIdRef.current = state.user?.id ?? null;

  const refreshSession = useCallback(async () => {
    const startedFor = userIdRef.current;
    try {
      const me = await getMe();
      setState(prev => {
        if (prev.user === null || prev.user.id !== startedFor) return prev;
        return {
          ...prev,
          user: me.user,
          tenants: me.tenants,
          memberships: me.memberships,
          settings: me.settings ?? {},
          access: me.access ?? {},
          accessPaused: me.access_paused === true,
        };
      });
      return true;
    } catch {
      // Silently: a caller that must react (TenantAccessContext) reads the false.
      return false;
    }
  }, []);

  // One value per state change, not per render: a re-render of whatever sits
  // above the provider must not re-render every `useAuth()` consumer.
  const value = useMemo<AuthContextValue>(
    () => ({
      ...state,
      signInEmail,
      signInGoogle,
      signInPhone,
      openPhoneSession,
      logout,
      refreshSession,
      resendVerificationEmail,
      resetPassword,
      completeEmailVerification,
      establishInviteCredential,
      claimInvite,
    }),
    [
      state,
      signInEmail,
      signInGoogle,
      signInPhone,
      openPhoneSession,
      logout,
      refreshSession,
      resendVerificationEmail,
      resetPassword,
      completeEmailVerification,
      establishInviteCredential,
      claimInvite,
    ],
  );

  return (
    <AuthContext.Provider value={value}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
}

/**
 * The auth context, or null outside an `AuthProvider`: for a screen that only shows the signed-in
 * name (the agent's work picker) and must still render where no provider is mounted.
 */
export function useOptionalAuth(): AuthContextValue | null {
  return useContext(AuthContext);
}
