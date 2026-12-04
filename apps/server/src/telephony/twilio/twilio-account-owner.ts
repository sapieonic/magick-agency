// Which Twilio account a dial's calls-per-second count belongs to (docs/twilio.md §2.3, TW12):
// the owning (parent) account when the account is a subaccount, else the account itself. The
// gate (`../dial-rate.ts`) is keyed by it, so the service's account and every tenant's
// subaccount of one parent count in one window, as do two tenants' subaccounts of one parent.
//
// Carrier facts it relies on:
//  - `GET /2010-04-01/Accounts/{sid}.json` answers the account with `owner_account_sid`: its
//    parent's SID for a subaccount, its own SID for a main account. Its body also carries the
//    account's Auth Token: only `owner_account_sid` is read, and the body is never logged.
//  - An account's owner never changes, so a known owner is kept for the life of the process.
//
// Whether Twilio counts a subaccount's dials against its parent's rate is not settled: the
// staging check (TW30) settles it. Keying by the owner is the side that cannot overshoot: if
// the rate is per subaccount, siblings registered here only share a window they did not need to.
//
// Nothing is stored: each process (the primary and each media worker) asks Twilio once per
// account, at that account's first dial, and keeps the answer. Until it has one (the first
// lookup, or one that failed: retried after {@link TWILIO_OWNER_LOOKUP_RETRY_MS}), the account
// counts in its own window, as every account did before.
import { TWILIO_ACCOUNT_SID } from './twilio-ids.js';

/** How long after a failed lookup an account's dials count in its own window before Twilio is asked again. */
export const TWILIO_OWNER_LOOKUP_RETRY_MS = 60_000;

/** Accounts remembered at most; past it the memory starts again (an owner is cheap to ask again). */
const MAX_ACCOUNTS = 1000;

/** Account SID → its owner's SID (its own for a main account). */
const owners = new Map<string, string>();
/** Account SID → when its last lookup failed. */
const failedAt = new Map<string, number>();
/** Account SID → the lookup in flight, shared by the dials that wait on it. */
const inFlight = new Map<string, Promise<string | null>>();

/** Asks Twilio for the account's `owner_account_sid`; null when it could not tell. */
export type TwilioOwnerLookup = () => Promise<string | null>;

/** The owner already known for `accountSid`, if any. */
export function knownTwilioAccountOwner(accountSid: string): string | undefined {
  return owners.get(accountSid);
}

/** Record `accountSid`'s owner. Ignored unless both are Account SIDs. */
export function rememberTwilioAccountOwner(accountSid: string, ownerSid: string): void {
  if (!TWILIO_ACCOUNT_SID.test(accountSid) || !TWILIO_ACCOUNT_SID.test(ownerSid)) return;
  if (owners.size >= MAX_ACCOUNTS && !owners.has(accountSid)) owners.clear();
  owners.set(accountSid, ownerSid);
  failedAt.delete(accountSid);
}

/** Tests only: forget every owner and failure. */
export function clearTwilioAccountOwnersForTests(): void {
  owners.clear();
  failedAt.clear();
  inFlight.clear();
}

/**
 * The account `accountSid`'s dials count against for the calls-per-second gate: its owner once
 * known, else the account itself. Asks `lookup` when the owner is not known and no lookup failed
 * in the last {@link TWILIO_OWNER_LOOKUP_RETRY_MS}; concurrent dials share one lookup. Never
 * throws: a lookup that throws or answers anything but an Account SID is a failure.
 */
export async function twilioDialRateAccount(
  accountSid: string,
  lookup: TwilioOwnerLookup,
  now: () => number = Date.now,
): Promise<string> {
  const known = owners.get(accountSid);
  if (known) return known;
  const failed = failedAt.get(accountSid);
  if (failed !== undefined && now() - failed < TWILIO_OWNER_LOOKUP_RETRY_MS) return accountSid;
  let pending = inFlight.get(accountSid);
  if (!pending) {
    pending = lookup().catch(() => null);
    inFlight.set(accountSid, pending);
    void pending.finally(() => {
      if (inFlight.get(accountSid) === pending) inFlight.delete(accountSid);
    });
  }
  const owner = await pending;
  if (owner !== null && TWILIO_ACCOUNT_SID.test(owner)) {
    rememberTwilioAccountOwner(accountSid, owner);
    return owner;
  }
  if (failedAt.size >= MAX_ACCOUNTS && !failedAt.has(accountSid)) failedAt.clear();
  failedAt.set(accountSid, now());
  return accountSid;
}
