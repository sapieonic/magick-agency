import { useState } from 'react';
import { ACCOUNT_NAME_MAX_LENGTH, type RenameAccountErrorCode } from '@magick-agency/contracts/api/platform/auth';
import { ErrorText } from '@magick-agency/web-ui/components/ErrorText';
import { useTenant } from '../../contexts/TenantContext';
import { renameAccount } from '../../api/accounts';
import { errorCode } from '../../utils/agencyErrors';
import { getErrorMessage } from '@magick-agency/web-ui/errors';
import type { Account } from '../../types/auth';
import styles from './AccountsPage.module.css';

/**
 * Renaming an account in place, on its own row (docs/decisions.md AX1, AX2): a box, Save
 * and Cancel, and the name rule said under it before anyone types. Another account's
 * name is caught here, ignoring capitals and spaces as the server does, and the server's
 * 409 is still read for a name that changed meanwhile.
 */

/** The server's name key, closely enough for an early warning: spaces folded, capitals ignored. */
export function nameKey(name: string): string {
  return name.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
}

/** Why a name cannot be saved yet, in words, or null. */
export function renameProblem(name: string, current: string, others: readonly string[]): string | null {
  const trimmed = name.trim();
  if (!trimmed) return 'Type a name.';
  if (trimmed.length > ACCOUNT_NAME_MAX_LENGTH) return `Use ${ACCOUNT_NAME_MAX_LENGTH} characters or fewer.`;
  if (trimmed !== current && others.some((o) => nameKey(o) === nameKey(trimmed))) {
    return 'Another account already has this name.';
  }
  return null;
}

const REFUSAL_WORDS: Record<RenameAccountErrorCode, string> = {
  account_name_taken: 'Another account already has this name.',
  tenant_wide_membership_required: 'Only an admin with access to the whole organisation can rename accounts.',
};

export interface RenameAccountRowProps {
  account: Account;
  /** The other accounts' names, for the early "already has this name" check. */
  others: readonly string[];
  onCancel: () => void;
  onRenamed: (account: Account) => void;
}

export function RenameAccountRow({ account, others, onCancel, onRenamed }: RenameAccountRowProps) {
  const { tenantId } = useTenant();
  const [name, setName] = useState(account.name);
  const [saving, setSaving] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);

  const problem = renameProblem(name, account.name, others);
  const unchanged = name.trim() === account.name;
  const shown = serverError ?? (unchanged ? null : problem);
  const inputId = `rename-${account.id}`;

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!tenantId || saving || problem || unchanged) return;
    setSaving(true);
    setServerError(null);
    try {
      onRenamed(await renameAccount(tenantId, account.id, name.trim()));
    } catch (err) {
      const code = errorCode(err) as RenameAccountErrorCode | null;
      setServerError(code && code in REFUSAL_WORDS ? REFUSAL_WORDS[code] : getErrorMessage(err, 'Could not rename the account.'));
      setSaving(false);
    }
  };

  return (
    <tr data-testid={`account-rename-${account.id}`}>
      <td colSpan={4} className={styles.renameCell}>
        <form className={styles.renameForm} onSubmit={save}>
          <label htmlFor={inputId} className="sr-only">New name for {account.name}</label>
          <input
            id={inputId}
            type="text"
            value={name}
            maxLength={ACCOUNT_NAME_MAX_LENGTH}
            autoComplete="off"
            autoFocus
            disabled={saving}
            onChange={(e) => {
              setName(e.target.value);
              setServerError(null);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && !saving) onCancel();
            }}
            aria-describedby={`${inputId}-hint${shown ? ` ${inputId}-error` : ''}`}
            aria-invalid={shown ? true : undefined}
          />
          <button type="submit" className="btn-primary" disabled={saving || unchanged || problem !== null}>
            {saving ? 'Saving…' : 'Save'}
          </button>
          <button type="button" className="btn-secondary" onClick={onCancel} disabled={saving}>
            Cancel
          </button>
        </form>
        <p id={`${inputId}-hint`} className={styles.renameHint}>
          1 to {ACCOUNT_NAME_MAX_LENGTH} characters. Two accounts can’t share a name. Reports already made keep the old name.
        </p>
        {shown && <div id={`${inputId}-error`}><ErrorText message={shown} /></div>}
      </td>
    </tr>
  );
}
