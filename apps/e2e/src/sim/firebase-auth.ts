/**
 * A fake Firebase Authentication REST service: just enough of `identitytoolkit.googleapis.com`
 * and `securetoken.googleapis.com` for the Firebase JS SDK's email/password and mobile number flows
 * in the console. No SMS is sent: a spec reads the last code texted to a number (`smsCode`).
 *
 * The browser's requests to those hosts are routed here by Playwright (`fixtures/test.ts`);
 * nothing in the console changes. Tokens are unsigned (`alg: none`) JWTs with the claims of a
 * real ID token; the server accepts them because it runs with `FIREBASE_AUTH_EMULATOR_HOST`,
 * which puts firebase-admin's verifier in emulator mode: no signature check, and a revocation
 * lookup (`accounts:lookup` by `localId`) sent here, to the emulator host.
 */
import { randomInt, randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { RECAPTCHA_TOKEN } from './recaptcha.js';

export interface FakeUser {
  localId: string;
  /** Null for an account made by signing in with a mobile number, which has {@link phoneNumber}. */
  email: string | null;
  password: string;
  phoneNumber?: string;
  displayName?: string;
  createdAt: number;
}

const newLocalId = (): string => randomUUID().replace(/-/g, '').slice(0, 28);

const b64url = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString('base64url');

export class FakeFirebaseAuth {
  private readonly byEmail = new Map<string, FakeUser>();
  private readonly byPhone = new Map<string, FakeUser>();
  /** An SMS code waiting to be entered, by the `sessionInfo` its sender was given. */
  private readonly codes = new Map<string, { phoneNumber: string; code: string }>();
  /** By token: whose it is, and when they signed in (a refreshed token keeps that `auth_time`). */
  private readonly refreshTokens = new Map<string, { localId: string; signedInAt: number }>();

  constructor(private readonly projectId: string) {}

  reset(): void {
    this.byEmail.clear();
    this.byPhone.clear();
    this.codes.clear();
    this.refreshTokens.clear();
  }

  /** A registered user by email (case-insensitive), or null. */
  userByEmail(email: string): FakeUser | null {
    return this.byEmail.get(email.trim().toLowerCase()) ?? null;
  }

  private get users(): FakeUser[] {
    return [...this.byEmail.values(), ...this.byPhone.values()];
  }

  /** The last code texted to a number (E.164) and not used yet, or null. */
  smsCode(phoneNumber: string): string | null {
    return [...this.codes.values()].reverse().find((c) => c.phoneNumber === phoneNumber)?.code ?? null;
  }

  /** Register (or re-password) an account, as if the user had signed up. */
  upsertUser(email: string, password: string, displayName?: string): FakeUser {
    const key = email.trim().toLowerCase();
    const existing = this.byEmail.get(key);
    if (existing) {
      existing.password = password;
      if (displayName) existing.displayName = displayName;
      return existing;
    }
    const user: FakeUser = { localId: newLocalId(), email: key, password, displayName, createdAt: Date.now() };
    this.byEmail.set(key, user);
    return user;
  }

  /** `signedInAgoSeconds`: the sign-in behind the token happened that long ago (its `auth_time`). */
  idToken(user: FakeUser, signedInAgoSeconds = 0): string {
    const now = Math.floor(Date.now() / 1000);
    const payload = {
      iss: `https://securetoken.google.com/${this.projectId}`,
      aud: this.projectId,
      auth_time: now - signedInAgoSeconds,
      user_id: user.localId,
      sub: user.localId,
      iat: now,
      exp: now + 3600,
      ...(user.email === null ? {} : { email: user.email, email_verified: true }),
      ...(user.phoneNumber ? { phone_number: user.phoneNumber } : {}),
      ...(user.displayName ? { name: user.displayName } : {}),
      firebase: user.email === null
        ? { identities: { phone: [user.phoneNumber] }, sign_in_provider: 'phone' }
        : { identities: { email: [user.email] }, sign_in_provider: 'password' },
    };
    return `${b64url({ alg: 'none', typ: 'JWT' })}.${b64url(payload)}.`;
  }

  private session(user: FakeUser): Record<string, unknown> {
    const refreshToken = `rt_${randomUUID()}`;
    this.refreshTokens.set(refreshToken, { localId: user.localId, signedInAt: Date.now() });
    return {
      kind: 'identitytoolkit#VerifyPasswordResponse',
      localId: user.localId,
      ...(user.email === null ? { phoneNumber: user.phoneNumber } : { email: user.email }),
      displayName: user.displayName ?? '',
      idToken: this.idToken(user),
      registered: true,
      refreshToken,
      expiresIn: '3600',
    };
  }

  private userByToken(idToken: unknown): FakeUser | null {
    if (typeof idToken !== 'string') return null;
    try {
      const payload = JSON.parse(Buffer.from(idToken.split('.')[1] ?? '', 'base64url').toString('utf8')) as { sub?: string };
      return this.users.find((u) => u.localId === payload.sub) ?? null;
    } catch {
      return null;
    }
  }

  private userInfo(user: FakeUser): Record<string, unknown> {
    return {
      localId: user.localId,
      displayName: user.displayName,
      ...(user.email === null ? {
        phoneNumber: user.phoneNumber,
        providerUserInfo: [{ providerId: 'phone', phoneNumber: user.phoneNumber, rawId: user.phoneNumber }],
      } : {
        email: user.email,
        emailVerified: true,
        providerUserInfo: [{ providerId: 'password', email: user.email, federatedId: user.email, rawId: user.email, displayName: user.displayName }],
        passwordUpdatedAt: user.createdAt,
      }),
      validSince: String(Math.floor(user.createdAt / 1000)),
      lastLoginAt: String(Date.now()),
      createdAt: String(user.createdAt),
      lastRefreshAt: new Date().toISOString(),
    };
  }

  /**
   * Handle `/identitytoolkit.googleapis.com/...` and `/securetoken.googleapis.com/...`.
   * Returns false when the path is not ours.
   */
  handle(path: string, body: string, contentType: string, res: ServerResponse, req: IncomingMessage): boolean {
    const cors = {
      'access-control-allow-origin': String(req.headers.origin ?? '*'),
      'access-control-allow-headers': '*',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
    };
    const send = (status: number, payload: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json', ...cors });
      res.end(JSON.stringify(payload));
    };
    const fail = (message: string) => send(400, { error: { code: 400, message, errors: [{ message, domain: 'global', reason: 'invalid' }] } });
    const failed = (message: string): true => { fail(message); return true; };

    if (!path.startsWith('/identitytoolkit.googleapis.com/') && !path.startsWith('/securetoken.googleapis.com/')) return false;
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors);
      res.end();
      return true;
    }

    let json: Record<string, unknown> = {};
    if (contentType.includes('application/x-www-form-urlencoded')) {
      json = Object.fromEntries(new URLSearchParams(body));
    } else if (body) {
      try { json = JSON.parse(body) as Record<string, unknown>; } catch { /* empty */ }
    }
    const op = path.split('/').pop() ?? '';

    if (path.startsWith('/securetoken.googleapis.com/')) {
      const session = this.refreshTokens.get(String(json['refresh_token'] ?? ''));
      const user = session ? this.users.find((u) => u.localId === session.localId) : undefined;
      if (!session || !user) return failed('INVALID_REFRESH_TOKEN');
      const idToken = this.idToken(user, Math.floor((Date.now() - session.signedInAt) / 1000));
      send(200, {
        access_token: idToken, expires_in: '3600', token_type: 'Bearer',
        refresh_token: json['refresh_token'], id_token: idToken, user_id: user.localId, project_id: this.projectId,
      });
      return true;
    }

    switch (op) {
      case 'accounts:signInWithPassword': {
        const user = this.byEmail.get(String(json['email'] ?? '').trim().toLowerCase());
        if (!user) return failed('EMAIL_NOT_FOUND');
        if (user.password !== json['password']) return failed('INVALID_PASSWORD');
        send(200, this.session(user));
        return true;
      }
      case 'accounts:signUp': {
        const email = String(json['email'] ?? '').trim().toLowerCase();
        if (!email) return failed('MISSING_EMAIL');
        if (this.byEmail.has(email)) return failed('EMAIL_EXISTS');
        const password = String(json['password'] ?? '');
        if (password.length < 6) return failed('WEAK_PASSWORD : Password should be at least 6 characters');
        const user = this.upsertUser(email, password, typeof json['displayName'] === 'string' ? json['displayName'] : undefined);
        send(200, { kind: 'identitytoolkit#SignupNewUserResponse', ...this.session(user) });
        return true;
      }
      case 'accounts:sendVerificationCode': {
        // The browser proves it is a person first: `RECAPTCHA_SCRIPT` answers this token.
        if (json['recaptchaToken'] !== RECAPTCHA_TOKEN) return failed('CAPTCHA_CHECK_FAILED');
        const phoneNumber = String(json['phoneNumber'] ?? '');
        if (!/^\+\d{8,15}$/.test(phoneNumber)) return failed('INVALID_PHONE_NUMBER');
        const sessionInfo = `sms_${randomUUID()}`;
        this.codes.set(sessionInfo, { phoneNumber, code: String(randomInt(100_000, 1_000_000)) });
        send(200, { sessionInfo });
        return true;
      }
      case 'accounts:signInWithPhoneNumber': {
        const sessionInfo = String(json['sessionInfo'] ?? '');
        const sent = this.codes.get(sessionInfo);
        if (!sent) return failed('SESSION_EXPIRED');
        if (sent.code !== json['code']) return failed('INVALID_CODE');
        this.codes.delete(sessionInfo);
        // Firebase gives a number one account for as long as it exists.
        const existing = this.byPhone.get(sent.phoneNumber);
        const user = existing ?? { localId: newLocalId(), email: null, password: '', phoneNumber: sent.phoneNumber, createdAt: Date.now() };
        this.byPhone.set(sent.phoneNumber, user);
        send(200, { ...this.session(user), isNewUser: !existing });
        return true;
      }
      case 'accounts:lookup': {
        // The browser SDK looks up by `idToken`; firebase-admin in emulator mode (the server's
        // revocation check on every verify) looks up by `localId`.
        if (Array.isArray(json['localId']) || Array.isArray(json['email'])) {
          const ids = new Set((json['localId'] as string[] | undefined) ?? []);
          const emails = new Set(((json['email'] as string[] | undefined) ?? []).map((e) => e.toLowerCase()));
          const users = this.users.filter((u) => ids.has(u.localId) || (u.email !== null && emails.has(u.email)));
          send(200, { kind: 'identitytoolkit#GetAccountInfoResponse', ...(users.length ? { users: users.map((u) => this.userInfo(u)) } : {}) });
          return true;
        }
        const user = this.userByToken(json['idToken']);
        if (!user) return failed('INVALID_ID_TOKEN');
        send(200, { kind: 'identitytoolkit#GetAccountInfoResponse', users: [this.userInfo(user)] });
        return true;
      }
      case 'accounts:update': {
        const user = this.userByToken(json['idToken']);
        if (!user) return failed('INVALID_ID_TOKEN');
        if (typeof json['password'] === 'string') user.password = json['password'];
        if (typeof json['displayName'] === 'string') user.displayName = json['displayName'];
        send(200, { kind: 'identitytoolkit#SetAccountInfoResponse', ...this.userInfo(user), idToken: this.idToken(user), refreshToken: `rt_${randomUUID()}`, expiresIn: '3600' });
        return true;
      }
      case 'accounts:sendOobCode':
        if (!this.byEmail.has(String(json['email'] ?? '').trim().toLowerCase())) return failed('EMAIL_NOT_FOUND');
        send(200, { kind: 'identitytoolkit#GetOobConfirmationCodeResponse', email: json['email'] });
        return true;
      case 'accounts:createAuthUri':
        send(200, { kind: 'identitytoolkit#CreateAuthUriResponse', registered: this.byEmail.has(String(json['identifier'] ?? '').toLowerCase()), signinMethods: ['password'] });
        return true;
      case 'projects':
        send(200, { projectId: this.projectId, authorizedDomains: ['localhost', '127.0.0.1'] });
        return true;
      case 'recaptchaParams':
        send(200, { kind: 'identitytoolkit#GetRecaptchaParamResponse', recaptchaSiteKey: 'e2e-site-key' });
        return true;
      case 'recaptchaConfig':
        send(200, { recaptchaEnforcementState: [] });
        return true;
      default:
        fail(`UNSUPPORTED_OPERATION ${op}`);
        return true;
    }
  }
}
