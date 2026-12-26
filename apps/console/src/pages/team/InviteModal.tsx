import { useEffect, useRef, useState } from 'react';
import { UserPlus } from 'lucide-react';
import { INVITE_NAME_MAX_LENGTH } from '@magick-agency/contracts/api/platform/team';
import { searchCountryLabel } from '@magick-agency/domain/customer-search-number';
import { parseSignInNumber, signInCountries } from '@magick-agency/domain/sign-in-number';
import { looksLikeNumber } from '@magick-agency/web-ui/personSearch';
import { Modal } from '@magick-agency/web-ui/components/Modal';
import { useAuth } from '../../contexts/AuthContext';
import { useTenant } from '../../contexts/TenantContext';
import { useAccounts } from '../../hooks/useAccounts';
import { usePhoneSignInConfig } from '../../hooks/usePhoneSignInConfig';
import {
  InviteHandoff,
  InviteRoleSelect,
  inviteHandoffTitle,
  useInviteSubmission,
  type Invitee,
  type InviteRole,
} from './inviteForm';
import { AccountSeatsPicker } from './AccountSeatsPicker';
import type { AccessRole } from '../../types/team';
import {
  ALL_ACCOUNTS,
  SEVERAL_ACCOUNTS,
  inviteAccountId,
  inviterScope,
  type InviteAccountChoice,
} from './inviteScope';
import { INVITE_ROLES } from './teamRoles';
import styles from './TeamPage.module.css';

/** The roles an invite seat may carry, highest first (the server takes `account_admin` and below). */
const INVITE_SEAT_ROLES = INVITE_ROLES.map((r) => r.value as AccessRole);

/** A mobile number's one role (docs/mobile-number-sign-in.md MN3). */
const NUMBER_ROLES: AccessRole[] = ['agent'];

const asAgent = (seats: Record<string, AccessRole>): Record<string, AccessRole> =>
  Object.fromEntries(Object.keys(seats).map((id) => [id, 'agent']));

export interface InviteModalProps {
  /** Dismiss without having created anything. */
  onClose: () => void;
  /** The supervisor is finished with the hand-off panel: close it. */
  onInvited: () => void;
  /** An invite was created — refresh the member list, but leave the modal open. */
  onCreated: () => void;
}

export function InviteModal({ onClose, onInvited, onCreated }: InviteModalProps) {
  const { memberships } = useAuth();
  const { tenantId, accountId: currentAccountId, accounts: myAccounts } = useTenant();
  const { accounts } = useAccounts();
  /** Null while a number cannot be invited (MN9): the form is then the email form. */
  const phoneSignIn = usePhoneSignInConfig();
  /** An email address or, where it is offered, a mobile number. */
  const [contact, setContact] = useState('');
  const [name, setName] = useState('');
  const [pickedCountry, setPickedCountry] = useState<string | null>(null);
  const [contactError, setContactError] = useState<string | null>(null);
  const contactRef = useRef<HTMLInputElement>(null);
  /** What was picked for an email address; a number is always an agent, and does not change this. */
  const [pickedRole, setPickedRole] = useState<InviteRole>('viewer');
  const callingCodes = phoneSignIn?.calling_codes ?? [];
  const country = pickedCountry ?? callingCodes[0] ?? '';
  const byNumber = phoneSignIn !== null && looksLikeNumber(contact);
  const number = byNumber ? parseSignInNumber(contact, country, callingCodes) : null;
  const role = byNumber ? 'agent' : pickedRole;
  /**
   * The inviter's own account when they are held to it (the server refuses any other),
   * so there is one answer and it is filled in. Otherwise nothing: the inviter picks an
   * account, or "All accounts", on purpose (`inviteScope.ts` says why there is no
   * default). When the page cannot tell which account the server holds them to, the
   * field offers nothing and says why.
   *
   * Derived on every render, not seeded once: memberships and the account in view can
   * resolve while the modal is open, and a choice seeded before then would name no
   * option (or one the server refuses).
   */
  const scope = inviterScope(memberships, tenantId, currentAccountId);
  const scopedTo = scope.kind === 'account' ? scope.accountId : null;
  const scopeUnknown = scope.kind === 'unknown';
  const [pickedAccount, setPickedAccount] = useState<InviteAccountChoice>('');
  const accountChoice: InviteAccountChoice = scopedTo ?? (scopeUnknown ? '' : pickedAccount);
  /* A scoped inviter's one account is offered even before (or without) the tenant's list,
     named from the switcher's list, so the select never shows a value with no option. */
  const offeredAccounts = scopeUnknown ? [] : scopedTo
    ? [{
      id: scopedTo,
      name: accounts.find((a) => a.id === scopedTo)?.name
        ?? myAccounts?.find((a) => a.id === scopedTo)?.name
        ?? 'Your account',
    }]
    : accounts;
  /**
   * The invite that succeeded, which swaps the form for the hand-off panel.
   *
   * The modal deliberately does NOT close on success. Closing was right while
   * "Send Invite" was believed to send something; now that the supervisor may be
   * the delivery mechanism, dismissing the one screen that tells them so — and
   * carries the address and the link — would lose the whole point.
   */
  const { submitting, error, created, submit, clearCreated } = useInviteSubmission(tenantId, onCreated);
  /**
   * Not while the request is in flight: if the server could not email the invitee, the
   * hand-off that follows is the only place the link is shown, and closing first loses it
   * while the invite is still created. Covers Cancel, the overlay, Escape and the close button.
   */
  const close = () => {
    if (!submitting) onClose();
  };

  /** The accounts ticked under "Several accounts", each with its role (AX10). */
  const [pickedSeats, setSeats] = useState<Record<string, AccessRole>>({});
  const seats = byNumber ? asAgent(pickedSeats) : pickedSeats;
  const several = accountChoice === SEVERAL_ACCOUNTS;
  const severalSeats = Object.entries(seats).map(([account_id, seatRole]) => ({
    account_id,
    role: seatRole as InviteRole,
  }));

  const chosenAccountId = inviteAccountId(accountChoice);
  const accountChosen = several ? severalSeats.length > 0 : chosenAccountId !== null;

  /** Who the field names, or why it names nobody. The browser checks an address when it is alone. */
  const readInvitee = (): Invitee | string => {
    if (number) return number.ok ? { phone: number.e164, name: name.trim() } : number.message;
    const email = contact.trim();
    return !phoneSignIn || /^\S+@\S+\.\S+$/.test(email)
      ? { email }
      : 'Enter an email address like name@example.com, or a mobile number.';
  };

  const checkContact = () => {
    const invitee = readInvitee();
    if (contact.trim() && typeof invitee === 'string') setContactError(invitee);
  };

  // What the server said about the person is about this field.
  useEffect(() => { if (error) contactRef.current?.focus(); }, [error]);

  /** The next agent: the account stays, the person does not. */
  const inviteAnother = () => {
    setContact('');
    setName('');
    clearCreated();
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const to = readInvitee();
    if (typeof to === 'string') {
      setContactError(to);
      contactRef.current?.focus();
      return;
    }
    if ('email' in to ? !to.email : !to.name) return;
    if (several) {
      if (severalSeats.length === 0) return;
      // The server issues the invitation on the strongest seat, not the first ticked; the
      // submission takes that role (`strongestSeat`) and the hand-off the seat it answers with.
      void submit({ to, role, accountId: undefined, accounts: severalSeats });
      return;
    }
    // Never sent without an explicit account: an absent `account_id` is every account.
    if (chosenAccountId === null) return;
    void submit({ to, role, accountId: chosenAccountId });
  };

  if (created) {
    return (
      /* Overlay click, Escape and the close button all finish the hand-off. The key makes it a dialog
         of its own, so focus moves into it and its title is read out. */
      <Modal key="handoff" open size="sm" onClose={onInvited} title={inviteHandoffTitle(created)}>
        {(created.result.accounts_not_added?.length ?? 0) > 0 && (
          <p className={styles.accessWarning} role="status" data-testid="invite-accounts-not-added">
            We couldn’t add them to {created.result.accounts_not_added!
              .map((id) => accounts.find((a) => a.id === id)?.name ?? 'one account')
              .join(', ')}. Add those from Account access once they’ve joined.
          </p>
        )}
        <InviteHandoff created={created} />
        <div className={styles.modalFooter}>
          {'phone' in created.to && (
            <button type="button" className="btn-secondary" onClick={inviteAnother}>
              <UserPlus size={14} />
              Invite another
            </button>
          )}
          <button type="button" className="btn-primary" onClick={onInvited} data-autofocus="true">
            Done
          </button>
        </div>
      </Modal>
    );
  }

  return (
    <Modal key="form" open size="sm" onClose={close} title="Invite team member">
      {/* `ph-no-capture`: a mobile number is typed here (MN11). */}
      <form onSubmit={handleSubmit} className="ph-no-capture">
        <div className="form-group">
          <label htmlFor="invite-email">{phoneSignIn ? 'Email or mobile number' : 'Email'}</label>
          <input
            ref={contactRef}
            id="invite-email"
            type={phoneSignIn ? 'text' : 'email'}
            inputMode="email"
            autoCapitalize="none"
            autoComplete="off"
            placeholder={phoneSignIn ? undefined : 'user@example.com'}
            value={contact}
            onChange={(e) => { setContact(e.target.value); setContactError(null); }}
            onBlur={checkContact}
            aria-invalid={contactError ? true : undefined}
            aria-describedby={phoneSignIn ? 'invite-contact-hint' : undefined}
            required
            data-autofocus="true"
          />
          {phoneSignIn && (contactError
            ? <p id="invite-contact-hint" className="error-text" role="alert">{contactError}</p>
            : (
              <p id="invite-contact-hint" className={styles.fieldHint}>
                {number?.ok
                  ? `They will sign in with ${number.formatted}.`
                  : 'Use a mobile number for an agent who has no email address.'}
              </p>
            ))}
        </div>
        {byNumber && callingCodes.length > 1 && (
          <div className="form-group">
            <label htmlFor="invite-country">Country</label>
            <select
              id="invite-country"
              value={country}
              onChange={(e) => { setPickedCountry(e.target.value); setContactError(null); }}
            >
              {signInCountries(callingCodes).map((c) => (
                <option key={c.callingCode} value={c.callingCode}>{searchCountryLabel(c)}</option>
              ))}
            </select>
          </div>
        )}
        {byNumber && (
          <div className="form-group">
            <label htmlFor="invite-name">Name</label>
            <input
              id="invite-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={INVITE_NAME_MAX_LENGTH}
              autoComplete="off"
              aria-describedby="invite-name-hint"
              required
            />
            <p id="invite-name-hint" className={styles.fieldHint}>Your team sees this name in lists and reports.</p>
          </div>
        )}
        {byNumber ? (
          <div className={`form-group ${styles.formFixed}`}>
            <label htmlFor="invite-role">Role</label>
            <input id="invite-role" value="Agent" readOnly aria-describedby="invite-role-reason" />
            <p id="invite-role-reason" className={styles.fieldHint}>
              Somebody who signs in with a mobile number can only be an agent. For another role, use their email address.
            </p>
          </div>
        ) : !several && (
          <div className="form-group">
            <label htmlFor="invite-role">Role</label>
            <InviteRoleSelect id="invite-role" value={role} onChange={setPickedRole} />
          </div>
        )}
        <div className="form-group">
          <label htmlFor="invite-account">Account</label>
          <select
            id="invite-account"
            value={accountChoice}
            onChange={(e) => setPickedAccount(e.target.value)}
            required
            disabled={scopeUnknown}
            aria-describedby="invite-account-hint"
          >
            {!scopedTo && (
              <option value="" disabled>
                Choose an account
              </option>
            )}
            {offeredAccounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
            {scope.kind === 'tenant' && <option value={ALL_ACCOUNTS}>All accounts (whole organisation)</option>}
            {scope.kind === 'tenant' && offeredAccounts.length > 1 && (
              <option value={SEVERAL_ACCOUNTS}>Several accounts…</option>
            )}
          </select>
          <p id="invite-account-hint" className={styles.fieldHint}>
            {scopeUnknown
              ? 'Your access covers particular accounts rather than the whole organisation, and this invite can’t tell which one it may use. Ask an admin with access to the whole organisation to send it.'
              : scopedTo
              ? 'You can invite people to your own account only.'
              : several
              ? 'Tick each account they’ll work in and choose their role there. One invitation covers them all.'
              : 'The account they’ll work in. Choose “All accounts” only for someone who should reach every account.'}
          </p>
        </div>
        {several && (
          <AccountSeatsPicker
            idPrefix="invite-seat"
            accounts={offeredAccounts}
            seats={seats}
            roles={byNumber ? NUMBER_ROLES : INVITE_SEAT_ROLES}
            defaultRole={role}
            onChange={setSeats}
            disabled={submitting}
          />
        )}
        {error && <p className="error-text" role="alert">{error}</p>}
        <div className={styles.modalFooter}>
          <button type="button" className="btn-secondary" onClick={close} disabled={submitting}>
            Cancel
          </button>
          {/* "Send invite", the same words as the new-account invite on Accounts: the server
              emails every invite it can, and the panel that follows says plainly when it
              could not, with the link to pass on. */}
          <button
            type="submit"
            className="btn-primary"
            disabled={submitting || !contact.trim() || (byNumber && !name.trim()) || !accountChosen}
          >
            <UserPlus size={14} />
            {/* Nothing is sent to a number: the panel that follows gives the link to pass on (MN8). */}
            {byNumber ? (submitting ? 'Creating…' : 'Create invite') : (submitting ? 'Sending...' : 'Send invite')}
          </button>
        </div>
      </form>
    </Modal>
  );
}
