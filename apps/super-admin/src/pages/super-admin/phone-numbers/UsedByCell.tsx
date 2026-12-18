import type { PhoneNumber } from '@magick-agency/contracts/api/platform/super-admin';
import styles from '../SAPhoneNumbersPage.module.css';

/**
 * The "Used by" cell of the numbers list (docs/decisions.md AN13): per tenant the number is
 * assigned to, "All accounts" or the accounts it is dedicated to, each account's default
 * marked. "—" when the number is assigned to no tenant, or the server is older and does not
 * send `used_by`.
 */
export function UsedByCell({ usedBy }: { usedBy: PhoneNumber['used_by'] }) {
  if (!usedBy || usedBy.length === 0) return <span className={styles.regionText}>—</span>;
  return (
    <div className={styles.usedByList}>
      {usedBy.map((t) => (
        <div key={t.tenant_id} className={styles.usedByRow} data-testid={`used-by-${t.tenant_id}`}>
          <span className={styles.usedByTenant}>{t.tenant_name}:</span>{' '}
          {t.used_by === 'all'
            ? <span>All accounts</span>
            : t.accounts.length === 0
              // Dedicated only to accounts since deleted: no live account of the tenant may use it.
              ? <span>No live account</span>
              : (
              <span>
                {t.accounts.map((a, i) => (
                  <span key={a.account_id}>
                    {i > 0 ? ', ' : ''}
                    {a.account_name}
                    {a.is_default && <span className={styles.usedByDefault}> (default)</span>}
                  </span>
                ))}
              </span>
            )}
        </div>
      ))}
    </div>
  );
}
