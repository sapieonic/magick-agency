import type { AccessRole } from '../../types/team';
import { getRoleLabel } from './teamRoles';
import styles from './TeamPage.module.css';

/**
 * A list of accounts, each with a tick and, once ticked, the role for that account. Used
 * by the Account access panel and by the invite's "Several accounts" (AC4, AC10): one
 * person can hold a different role in each account, so the role sits on the row.
 */
export interface AccountSeatsPickerProps {
  /** For ids and labels, unique on the page. */
  idPrefix: string;
  accounts: ReadonlyArray<{ id: string; name: string }>;
  /** Ticked accounts and their roles. */
  seats: Readonly<Record<string, AccessRole>>;
  /** The roles the caller may give, highest first; the first is what a new tick starts on
   *  unless `defaultRole` is one of them. */
  roles: readonly AccessRole[];
  defaultRole?: AccessRole;
  onChange: (seats: Record<string, AccessRole>) => void;
  disabled?: boolean;
}

export function AccountSeatsPicker({
  idPrefix,
  accounts,
  seats,
  roles,
  defaultRole,
  onChange,
  disabled,
}: AccountSeatsPickerProps) {
  const startRole = defaultRole && roles.includes(defaultRole) ? defaultRole : roles[roles.length - 1];

  const toggle = (id: string, on: boolean) => {
    const next = { ...seats };
    if (on && startRole) next[id] = startRole;
    else delete next[id];
    onChange(next);
  };

  return (
    <div className={styles.seatList} role="group" aria-label="Accounts">
      {accounts.map((account) => {
        const ticked = account.id in seats;
        const checkId = `${idPrefix}-${account.id}`;
        const role = seats[account.id];
        return (
          <div key={account.id} className={styles.seatRow} data-testid={`seat-row-${account.id}`}>
            <input
              id={checkId}
              type="checkbox"
              checked={ticked}
              disabled={disabled}
              onChange={(e) => toggle(account.id, e.target.checked)}
            />
            <label htmlFor={checkId} className={`${styles.seatName} ${ticked ? '' : styles.seatNameOff}`}>
              {account.name}
            </label>
            {ticked && role ? (
              <select
                aria-label={`Role in ${account.name}`}
                value={role}
                disabled={disabled || roles.length < 2}
                onChange={(e) => onChange({ ...seats, [account.id]: e.target.value as AccessRole })}
              >
                {/* A role the caller cannot give (the member already holds it) is shown, not offered. */}
                {!roles.includes(role) && <option value={role} disabled>{getRoleLabel(role)}</option>}
                {roles.map((r) => (
                  <option key={r} value={r}>{getRoleLabel(r)}</option>
                ))}
              </select>
            ) : <span />}
          </div>
        );
      })}
    </div>
  );
}
