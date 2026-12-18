import { useCallback, useEffect, useMemo, useState } from 'react';
import { Pencil, Phone } from 'lucide-react';
import { PageHeader } from '@magick-agency/web-ui/components/PageHeader';
import { LoadingSpinner } from '@magick-agency/web-ui/components/LoadingSpinner';
import { ErrorAlert } from '@magick-agency/web-ui/components/ErrorAlert';
import { EmptyState } from '@magick-agency/web-ui/components/EmptyState';
import { formatPhone } from '@magick-agency/web-ui/format';
import { getErrorMessage } from '@magick-agency/web-ui/errors';
import { useToast } from '@magick-agency/web-ui/contexts/ToastContext';
import type { OrganisationPhoneNumber } from '@magick-agency/contracts/api/agency/phone-numbers';
import { listOrganisationPhoneNumbers } from '../../api/phone-numbers';
import { useTenant } from '../../contexts/TenantContext';
import { useAccounts } from '../../hooks/useAccounts';
import { useAgencyCarriers } from '../../hooks/useAgencyCarriers';
import { PageDescription } from '../../components/common';
import { hasPermission } from '../../utils/permissions';
import type { Role } from '../../types/auth';
import { carrierName } from '../../utils/agencyCarriers';
import { errorStatus } from '../../utils/agencyErrors';
import { NumberAccountsModal } from './phone-numbers/NumberAccountsModal';
import { NUMBER_ACCOUNTS_FORBIDDEN, accountDefaults, groupNumbers } from './phone-numbers/numberAccounts';
import styles from './phone-numbers/PhoneNumbersSettings.module.css';

/**
 * Settings › Phone numbers (docs/decisions.md AN3–AN13): the organisation's numbers, and which of
 * its accounts may call from each. Organisation admins on a seat that covers the whole
 * organisation (`agency.phone_numbers.manage`, as the server requires); support adds and removes
 * the numbers themselves.
 *
 * Shared numbers and numbers dedicated to accounts are listed apart (Manas, 17 Dec 2026), so a
 * dedicated number never reads as part of the shared pool; moving one is an explicit edit.
 */

/** Who may open the page: the role on an organisation-wide seat, or why not. */
export type PhoneNumbersAccess = 'allowed' | 'account_scoped' | 'not_permitted';

export function phoneNumbersAccess(role: Role | undefined, organisationRole: Role | undefined): PhoneNumbersAccess {
  if (hasPermission(organisationRole, 'agency.phone_numbers.manage')) return 'allowed';
  if (hasPermission(role, 'agency.phone_numbers.manage')) return 'account_scoped';
  return 'not_permitted';
}

const DESCRIPTION = 'Numbers your organisation has. Choose which accounts may call from each.';
const TIPS = [
  'A number for all accounts can be used by every account, including accounts added later.',
  'A number dedicated to some accounts is hidden from every other account: it never shows in their campaigns, soft phone or inbound routes.',
  'Each account can have one default number. New campaign fills it in.',
  'Support adds and removes your organisation’s numbers. Ask them for a new one.',
];

export default function PhoneNumbersSettingsPage() {
  const { tenantId, role, organisationRole } = useTenant();
  const { showToast } = useToast();
  const access = phoneNumbersAccess(role, organisationRole);
  const allowed = access === 'allowed';
  const { accounts, loading: accountsLoading, error: accountsError, reload: reloadAccounts } = useAccounts();
  const { carriers } = useAgencyCarriers({ enabled: allowed });

  const [numbers, setNumbers] = useState<OrganisationPhoneNumber[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [refused, setRefused] = useState(false);
  const [filter, setFilter] = useState<string>('');
  const [editing, setEditing] = useState<OrganisationPhoneNumber | null>(null);

  const load = useCallback(async () => {
    if (!tenantId || !allowed) return;
    setLoadError(null);
    try {
      const res = await listOrganisationPhoneNumbers(tenantId);
      setNumbers(res.phone_numbers);
    } catch (err) {
      if (errorStatus(err) === 403) setRefused(true);
      else setLoadError(getErrorMessage(err, 'Could not load your phone numbers.'));
    }
  }, [tenantId, allowed]);

  useEffect(() => { void load(); }, [load]);

  const accountChoices = useMemo(
    () => accounts.filter((a) => a.status !== 'deleted').map((a) => ({ id: a.id, name: a.name })),
    [accounts],
  );
  const defaults = useMemo(() => accountDefaults(numbers ?? []), [numbers]);
  const groups = useMemo(() => groupNumbers(numbers ?? [], filter || null), [numbers, filter]);

  const carrierOf = (n: OrganisationPhoneNumber) => carrierName({
    telephony_provider: n.provider_name,
    telephony_credential_id: n.telephony_credential_id,
    label: carriers?.find((c) => c.telephony_credential_id === n.telephony_credential_id && n.telephony_credential_id !== null)?.label ?? null,
  });

  const onSaved = (updated: OrganisationPhoneNumber) => {
    setEditing(null);
    showToast(
      updated.used_by === 'all'
        ? `${formatPhone(updated.phone_number)} is now shared with all accounts.`
        : `${formatPhone(updated.phone_number)} is now only for ${updated.accounts.map((a) => a.account_name).join(', ')}.`,
      'success',
    );
    // The row from the save at once, then the whole list again: a default it took moves off another number.
    setNumbers((list) => (list ?? []).map((n) => (n.assignment_id === updated.assignment_id ? updated : n)));
    void load();
  };

  const header = <PageHeader title="Phone numbers" badge={numbers?.length} />;
  const description = <PageDescription pageKey="phone-numbers" description={DESCRIPTION} tips={TIPS} />;

  if (!allowed || refused) {
    return (
      <div className={styles.page}>
        <PageHeader title="Phone numbers" />
        <p className={styles.scopedNote} data-testid="phone-numbers-refused">
          {access === 'account_scoped'
            ? 'Your admin access covers one account rather than the whole organisation, so you can’t choose which accounts use each number. Ask an admin with access to the whole organisation.'
            : NUMBER_ACCOUNTS_FORBIDDEN}
        </p>
      </div>
    );
  }

  if (loadError && numbers === null) {
    return (
      <div className={styles.page}>
        {header}
        <ErrorAlert message={loadError} onRetry={() => void load()} />
      </div>
    );
  }

  if (numbers === null) {
    return (
      <div className={styles.page}>
        {header}
        <div className={styles.loadingWrap}><LoadingSpinner size="lg" /></div>
      </div>
    );
  }

  if (numbers.length === 0) {
    return (
      <div className={styles.page}>
        {header}
        {description}
        <EmptyState
          icon={<Phone size={32} />}
          title="No phone numbers yet"
          description="Support adds numbers to your organisation. Ask them for one, then choose here which accounts may call from it."
        />
      </div>
    );
  }

  const filterName = accountChoices.find((a) => a.id === filter)?.name ?? null;

  const table = (rows: OrganisationPhoneNumber[], empty: string, testId: string) => (
    <div className={styles.tableCard} data-testid={testId}>
      {rows.length === 0 ? <p className={styles.groupEmpty}>{empty}</p> : (
        <div className={styles.tableWrap}>
          <table>
            <thead>
              <tr>
                <th>Number</th>
                <th>Carrier</th>
                <th>Used by</th>
                <th>Inbound</th>
                <th><span className="sr-only">Actions</span></th>
              </tr>
            </thead>
            <tbody>
              {rows.map((n) => (
                <tr key={n.assignment_id} data-testid={`number-row-${n.assignment_id}`}>
                  <td>
                    <span className={styles.number}>{formatPhone(n.phone_number)}</span>
                    {n.label && <span className={styles.label}>{n.label}</span>}
                  </td>
                  <td><span className={styles.muted}>{carrierOf(n)}</span></td>
                  <td>
                    <div className={styles.chips}>
                      {n.used_by === 'all'
                        ? <span className={`${styles.chip} ${styles.chipShared}`}>All accounts</span>
                        : n.accounts.length === 0
                          // Dedicated only to accounts since deleted: no live account may use it.
                          ? <span className={styles.chip}>No account</span>
                          : n.accounts.map((a) => (
                          <span key={a.account_id} className={styles.chip}>
                            {a.account_name}{a.is_default ? ' · default' : ''}
                          </span>
                        ))}
                    </div>
                  </td>
                  <td>
                    {n.inbound_route
                      ? (
                        <span className={styles.route}>
                          {n.inbound_route.route_name}
                          <span className={styles.label}>{n.inbound_route.account_name}</span>
                        </span>
                      )
                      : n.inbound_linked
                        ? <span className={styles.muted}>No route answers it</span>
                        : <span className={styles.muted}>—</span>}
                  </td>
                  <td className={styles.actionsCell}>
                    <button
                      type="button"
                      className="btn-secondary"
                      onClick={() => setEditing(n)}
                      aria-label={`Choose accounts for ${formatPhone(n.phone_number)}`}
                      // The accounts to choose from: none while they load or could not be read.
                      disabled={accounts.length === 0 && (accountsLoading || accountsError !== null)}
                    >
                      <Pencil size={14} />
                      Edit
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );

  return (
    <div className={styles.page}>
      {header}
      {description}
      {loadError && <ErrorAlert message={loadError} onRetry={() => void load()} />}
      {accountsError && accounts.length === 0 && (
        <div data-testid="phone-numbers-accounts-error">
          <ErrorAlert
            message="Could not load your accounts, so you can’t change who uses a number yet."
            onRetry={() => void reloadAccounts()}
          />
        </div>
      )}

      {accountChoices.length > 1 && (
        <label className={styles.toolbar}>
          Show numbers for
          <select value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Show numbers for">
            <option value="">Every account</option>
            {accountChoices.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
        </label>
      )}

      <section className={styles.group} aria-labelledby="numbers-shared">
        <div className={styles.groupHead}>
          <h2 id="numbers-shared" className={styles.groupTitle}>Shared with all accounts</h2>
          <span className={styles.groupCount}>{groups.shared.length}</span>
        </div>
        <p className={styles.groupLead}>Every account can call from these, including accounts added later.</p>
        {table(groups.shared, 'No numbers are shared with all accounts.', 'numbers-shared')}
      </section>

      <section className={styles.group} aria-labelledby="numbers-dedicated">
        <div className={styles.groupHead}>
          <h2 id="numbers-dedicated" className={styles.groupTitle}>Dedicated to accounts</h2>
          <span className={styles.groupCount}>{groups.dedicated.length}</span>
        </div>
        <p className={styles.groupLead}>Only the accounts named can call from these. Other accounts never see them.</p>
        {table(
          groups.dedicated,
          filterName
            ? `No numbers are dedicated to ${filterName}.`
            : 'No numbers are dedicated to accounts. Edit a number to keep it for chosen accounts.',
          'numbers-dedicated',
        )}
      </section>

      {editing && (
        <NumberAccountsModal
          number={editing}
          accounts={accountChoices}
          currentDefaults={defaults}
          onClose={() => setEditing(null)}
          onSaved={onSaved}
        />
      )}
    </div>
  );
}
