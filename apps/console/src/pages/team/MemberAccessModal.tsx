import { useCallback, useEffect, useMemo, useState } from 'react';
import { roleAllowsPhoneOnly } from '@magick-agency/contracts/rbac';
import { Modal } from '@magick-agency/web-ui/components/Modal';
import { LoadingSpinner } from '@magick-agency/web-ui/components/LoadingSpinner';
import { ErrorAlert } from '@magick-agency/web-ui/components/ErrorAlert';
import { useAuth } from '../../contexts/AuthContext';
import { useTenant } from '../../contexts/TenantContext';
import { useAccounts } from '../../hooks/useAccounts';
import { getMemberAccess, updateMemberAccess } from '../../api/users';
import { errorCode } from '../../utils/agencyErrors';
import { joinAnd } from '../../utils/agencyCampaignConfigForm';
import { getErrorMessage } from '@magick-agency/web-ui/errors';
import type { AccessRole, MemberAccessErrorCode, MemberAccessResponse, TenantMember } from '../../types/team';
import type { Role } from '../../types/auth';
import { AccountSeatsPicker } from './AccountSeatsPicker';
import {
  ACCESS_REFUSAL_WORDS,
  accountsLost,
  accessActingSeat,
  assignableAccessRoles,
  bodyFrom,
  draftChanged,
  draftFrom,
  type AccessDraft,
} from './accountAccess';
import { getRoleLabel } from './teamRoles';
import { isPhoneOnly, memberName } from './MemberActionsMenu';
import styles from './TeamPage.module.css';

/**
 * Account access (docs/decisions.md AX4–AX10): which accounts a member opens, and their
 * role in each. An organisation admin chooses "All accounts, now and future" or "Only
 * these accounts", with a role per ticked account; a supervisor sees and changes their own
 * account's seat only, for agents. Save replaces the whole set at once, after a warning
 * that names any account the person will lose.
 */
export interface MemberAccessModalProps {
  member: TenantMember;
  currentRole: Role | undefined;
  onClose: () => void;
  /** Saved: the member list should be read again. */
  onSaved: (message: string) => void;
}

function refusalOf(err: unknown): MemberAccessErrorCode | null {
  const code = errorCode(err);
  return code && code in ACCESS_REFUSAL_WORDS ? (code as MemberAccessErrorCode) : null;
}

export function MemberAccessModal({ member, currentRole, onClose, onSaved }: MemberAccessModalProps) {
  const { memberships } = useAuth();
  const { tenantId, accountId: currentAccountId, accounts: myAccounts } = useTenant();
  const { accounts: tenantAccounts, loading: accountsLoading, error: accountsError, reload: reloadAccounts } = useAccounts();
  const acting = accessActingSeat(memberships, tenantId, currentAccountId);
  const orgWide = acting.orgWide;
  const headerAccount = orgWide ? null : currentAccountId;
  const phoneOnly = isPhoneOnly(member);
  const roles = assignableAccessRoles(acting.role ?? currentRole).filter((r) => !phoneOnly || roleAllowsPhoneOnly(r));
  const fallbackRole: AccessRole = roles.includes('viewer') ? 'viewer' : roles[roles.length - 1] ?? 'agent';
  const name = memberName(member);

  const [access, setAccess] = useState<MemberAccessResponse | null>(null);
  const [draft, setDraft] = useState<AccessDraft | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(() => {
    if (!tenantId) return;
    setLoadError(null);
    getMemberAccess(tenantId, headerAccount, member.user.id)
      .then((res) => {
        setAccess(res);
        setDraft(draftFrom(res, fallbackRole));
      })
      .catch((err: unknown) => setLoadError(getErrorMessage(err, 'Could not load this person’s access.')));
  }, [tenantId, headerAccount, member.user.id, fallbackRole]);

  useEffect(load, [load]);

  /** The accounts on offer: every account for an organisation admin, else the one in view. */
  const offered = useMemo(() => {
    if (orgWide) return tenantAccounts.map((a) => ({ id: a.id, name: a.name }));
    if (!currentAccountId) return [];
    const nameOf = access?.accounts.find((s) => s.account_id === currentAccountId)?.account_name
      ?? myAccounts?.find((a) => a.id === currentAccountId)?.name
      ?? 'This account';
    return [{ id: currentAccountId, name: nameOf }];
  }, [orgWide, tenantAccounts, currentAccountId, access, myAccounts]);

  const close = () => {
    if (!saving) onClose();
  };

  const lost = access && draft ? accountsLost(access, draft, offered) : [];
  const changed = access && draft ? draftChanged(access, draft, fallbackRole) : false;
  const nothingTicked = draft?.scope === 'accounts' && Object.keys(draft.seats).length === 0;
  // A supervisor may clear their own account (the agent keeps their others); an admin may not
  // leave someone with nothing: that is Remove.
  const emptyRefused = nothingTicked && (orgWide || (access?.other_accounts ?? 0) === 0);

  const save = async () => {
    if (!tenantId || !draft || saving) return;
    setSaving(true);
    setSaveError(null);
    try {
      // The version read with the panel: a save over another admin's change meanwhile is refused.
      await updateMemberAccess(tenantId, headerAccount, member.user.id, { ...bodyFrom(draft), version: access?.version });
      onSaved(`Saved ${name}’s account access.`);
    } catch (err) {
      const code = refusalOf(err);
      setSaveError(code ? ACCESS_REFUSAL_WORDS[code] : getErrorMessage(err, 'Could not save.'));
    } finally {
      setSaving(false);
    }
  };

  const body = () => {
    if (loadError) return <ErrorAlert message={loadError} onRetry={load} />;
    // An organisation admin picks from every account: without the list there is nothing to offer.
    if (orgWide && accountsError && tenantAccounts.length === 0) {
      return <ErrorAlert message="Could not load the organisation’s accounts." onRetry={reloadAccounts} />;
    }
    if (!access || !draft || (orgWide && accountsLoading && tenantAccounts.length === 0)) {
      return <div className={styles.accessNote}><LoadingSpinner size="sm" /></div>;
    }
    if (!access.editable) {
      const held = access.all_accounts
        ? [`All accounts (${getRoleLabel(access.all_accounts.role)})`]
        : access.accounts.map((s) => `${s.account_name} (${getRoleLabel(s.role)})`);
      return (
        <>
          <p className={styles.accessNote} data-testid="access-readonly">
            {name} can open: {joinAnd(held) || 'no accounts you can see'}.
          </p>
          <p className={styles.accessNote} data-testid="access-readonly-reason">
            {access.reason ? ACCESS_REFUSAL_WORDS[access.reason] : 'You can’t change this person’s access.'}
          </p>
        </>
      );
    }
    return (
      <>
        {orgWide && (
          <fieldset className={styles.scopeChoices}>
            <legend className="sr-only">Which accounts</legend>
            <label className={styles.scopeChoice}>
              <input
                type="radio"
                name="access-scope"
                checked={draft.scope === 'all'}
                onChange={() => setDraft({ ...draft, scope: 'all' })}
                disabled={saving}
              />
              All accounts, now and future
            </label>
            {draft.scope === 'all' && (
              <select
                aria-label="Role in every account"
                value={draft.allRole}
                onChange={(e) => setDraft({ ...draft, allRole: e.target.value as AccessRole })}
                disabled={saving}
              >
                {!roles.includes(draft.allRole) && <option value={draft.allRole} disabled>{getRoleLabel(draft.allRole)}</option>}
                {roles.map((r) => <option key={r} value={r}>{getRoleLabel(r)}</option>)}
              </select>
            )}
            <label className={styles.scopeChoice}>
              <input
                type="radio"
                name="access-scope"
                checked={draft.scope === 'accounts'}
                onChange={() => setDraft({ ...draft, scope: 'accounts' })}
                disabled={saving}
              />
              Only these accounts
            </label>
          </fieldset>
        )}
        {draft.scope === 'accounts' && (
          offered.length === 0
            ? <p className={styles.accessNote}>There are no accounts to choose from.</p>
            : (
              <AccountSeatsPicker
                idPrefix={`access-${member.user.id}`}
                accounts={offered}
                seats={draft.seats}
                roles={roles}
                defaultRole={fallbackRole}
                onChange={(seats) => setDraft({ ...draft, seats })}
                disabled={saving}
              />
            )
        )}
        {phoneOnly && <p className={styles.accessNote}>{ACCESS_REFUSAL_WORDS.email_required}</p>}
        {access.other_accounts > 0 && (
          <p className={styles.accessNote} data-testid="access-other-accounts">
            {name} also works in {access.other_accounts === 1 ? 'another account' : `${access.other_accounts} other accounts`}.
            That stays as it is.
          </p>
        )}
        {lost.length > 0 && !emptyRefused && (
          <p className={styles.accessWarning} role="status" data-testid="access-loss-warning">
            {name} will lose {joinAnd(lost)} when you save. If they have that account open, they move
            to an account they still have on their next page load. A call already in progress finishes first.
          </p>
        )}
        {emptyRefused && (
          <p className={styles.accessWarning} role="status" data-testid="access-empty">
            {ACCESS_REFUSAL_WORDS.no_accounts}
          </p>
        )}
        {saveError && <p className="error-text" role="alert">{saveError}</p>}
      </>
    );
  };

  const editable = Boolean(access?.editable && draft);

  return (
    <Modal
      open
      size="md"
      onClose={close}
      title="Account access"
      subtitle={`Which accounts ${name} can open, and what ${name} can do in each.`}
    >
      {body()}
      <div className={styles.modalFooter}>
        <button type="button" className="btn-secondary" onClick={close} disabled={saving}>
          {editable ? 'Cancel' : 'Close'}
        </button>
        {editable && (
          <button
            type="button"
            className="btn-primary"
            onClick={() => void save()}
            disabled={saving || !changed || emptyRefused}
            data-testid="access-save"
          >
            {saving ? 'Saving…' : 'Save access'}
          </button>
        )}
      </div>
    </Modal>
  );
}
