import { useCallback, useState } from 'react';
import { PhoneOutgoing } from 'lucide-react';
import type { SuperAdminTenantDiallingPolicy } from '@magick-agency/contracts/api/platform/super-admin';
import {
  AGENCY_ABANDONMENT_CEILING_COLUMN_MAX_PCT,
  AGENCY_ABANDONMENT_CEILING_MIN_PCT,
} from '@magick-agency/contracts/agency';
import { LoadingSpinner } from '@magick-agency/web-ui/components/LoadingSpinner';
import { ErrorAlert } from '@magick-agency/web-ui/components/ErrorAlert';
import { ErrorText } from '@magick-agency/web-ui/components/ErrorText';
import { useAsyncResource } from '@magick-agency/web-ui/hooks/useAsyncResource';
import { getTenantDiallingPolicy, updateTenantDiallingPolicy } from '../../../api/super-admin';
import { formatDateTime } from '../../../utils/operatorCopy';
import {
  bodyFromForm,
  clock,
  codesLine,
  formFromPolicy,
  type DiallingPolicyFormState,
} from './diallingPolicyForm';
import pageStyles from '../SATenantDetailPage.module.css';
import styles from './TenantDialling.module.css';

/**
 * The tenant page's Dialling tab (docs/security.md SEC19): the hours every call is held to, the
 * countries calls may go to, and the most an account admin may set a campaign's pause limit to.
 * Each is the platform's or the tenant's own; a change needs a reason, which goes in the audit
 * log with the values before and after. The save answers the stored policy, shown with no second read.
 */
export function SATenantDiallingTab({ tenantId }: { tenantId: string }) {
  const fetchPolicy = useCallback(() => getTenantDiallingPolicy(tenantId), [tenantId]);
  const { data, loading, error, reload } = useAsyncResource<SuperAdminTenantDiallingPolicy | null>(fetchPolicy, {
    initialData: null,
    errorMessage: 'Failed to load the dialling policy',
  });
  const [stored, setStored] = useState<{ policy: SuperAdminTenantDiallingPolicy; over: typeof data } | null>(null);
  const [saved, setSaved] = useState(false);
  const policy = stored && stored.over === data ? stored.policy : data;

  if (loading && !policy) return <LoadingSpinner size="sm" />;
  if (error && !policy) return <ErrorAlert message={error} onRetry={() => void reload()} />;
  if (!policy) return null;

  const { effective } = policy;
  return (
    <div className={pageStyles.section}>
      <div className={pageStyles.sectionHeader}>
        <h2><PhoneOutgoing size={18} /> Dialling</h2>
      </div>

      <dl className={styles.summary} data-testid="tenant-dialling-summary">
        <dt>Calling hours</dt>
        <dd>
          {clock(effective.calling_ceiling.start)} to {clock(effective.calling_ceiling.end)}, the customer’s local time.
          No campaign, note or supervisor can call outside them.
        </dd>
        <dt>Countries</dt>
        <dd>{codesLine(effective.allowed_calling_codes)}</dd>
        <dt>Highest pause limit</dt>
        <dd>{effective.max_abandonment_ceiling_pct}% abandoned calls</dd>
        <dt>Countries called</dt>
        <dd>{policy.dialled_calling_codes.length > 0 ? codesLine(policy.dialled_calling_codes) : 'Only the home country'}</dd>
        {policy.updated_at && (
          <>
            <dt>Last changed</dt>
            <dd>{formatDateTime(policy.updated_at)}</dd>
          </>
        )}
      </dl>

      {saved && <div className={pageStyles.success} role="status">Changes saved.</div>}

      <DiallingPolicyForm
        key={policy.updated_at ?? 'platform'}
        tenantId={tenantId}
        policy={policy}
        onSaved={(next) => {
          setStored({ policy: next, over: data });
          setSaved(true);
        }}
      />
    </div>
  );
}

function DiallingPolicyForm({ tenantId, policy, onSaved }: {
  tenantId: string;
  policy: SuperAdminTenantDiallingPolicy;
  onSaved: (next: SuperAdminTenantDiallingPolicy) => void;
}) {
  const [form, setForm] = useState<DiallingPolicyFormState>(() => formFromPolicy(policy));
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const set = (patch: Partial<DiallingPolicyFormState>) => setForm((f) => ({ ...f, ...patch }));
  const { platform } = policy;

  const onSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    const built = bodyFromForm(form, policy);
    if ('problem' in built) {
      setProblem(built.problem);
      return;
    }
    setProblem(null);
    setSaving(true);
    try {
      onSaved(await updateTenantDiallingPolicy(tenantId, built.body));
    } catch (err) {
      setProblem(err instanceof Error ? err.message : 'The change could not be saved.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <form className={`${pageStyles.form} ${styles.form}`} onSubmit={(e) => void onSubmit(e)} noValidate>
      <fieldset className={styles.group}>
        <legend>Calling hours</legend>
        <label className={pageStyles.checkboxLabel}>
          <input type="checkbox" checked={!form.ceilingOwn} onChange={(e) => set({ ceilingOwn: !e.target.checked })} />
          The platform’s ({clock(platform.calling_ceiling.start)} to {clock(platform.calling_ceiling.end)})
        </label>
        {form.ceilingOwn && (
          <div className={styles.row}>
            <label>
              From
              <input type="text" inputMode="numeric" value={form.ceilingStart} onChange={(e) => set({ ceilingStart: e.target.value })} aria-label="Calling hours from" placeholder="08:00" />
            </label>
            <label>
              To
              <input type="text" inputMode="numeric" value={form.ceilingEnd} onChange={(e) => set({ ceilingEnd: e.target.value })} aria-label="Calling hours to" placeholder="19:00" />
            </label>
          </div>
        )}
        <p className={pageStyles.hint} data-testid="ceiling-hint">
          24-hour HH:MM, in the customer’s local time. The platform’s hours suit lenders and collections.
          You may set narrower or wider hours for this organisation (9:00 AM to 9:00 PM for a client that is not a
          lender, say), but never outside {clock(policy.calling_ceiling_bound.start)} to {clock(policy.calling_ceiling_bound.end)}.
        </p>
      </fieldset>

      <fieldset className={styles.group}>
        <legend>Countries calls may go to</legend>
        <label className={pageStyles.checkboxLabel}>
          <input type="checkbox" checked={!form.codesOwn} onChange={(e) => set({ codesOwn: !e.target.checked })} />
          The platform’s ({codesLine(platform.allowed_calling_codes)})
        </label>
        {form.codesOwn && (
          <input type="text" value={form.codes} onChange={(e) => set({ codes: e.target.value })} aria-label="Country codes" placeholder="91, 44" />
        )}
        <p className={pageStyles.hint}>
          Country calling codes, separated by commas. 1 is the US and Canada only: list another country that
          shares +1 by its area code, like 1-876 for Jamaica or 1-809 for the Dominican Republic. Premium and
          international network ranges are always blocked.
        </p>
      </fieldset>

      <fieldset className={styles.group}>
        <legend>Highest pause limit</legend>
        <label className={pageStyles.checkboxLabel}>
          <input type="checkbox" checked={!form.maxOwn} onChange={(e) => set({ maxOwn: !e.target.checked })} />
          The platform’s ({platform.max_abandonment_ceiling_pct}%)
        </label>
        {form.maxOwn && (
          <label className={styles.inline}>
            <input type="number" min={AGENCY_ABANDONMENT_CEILING_MIN_PCT} max={AGENCY_ABANDONMENT_CEILING_COLUMN_MAX_PCT} step={0.1} value={form.maxPct} onChange={(e) => set({ maxPct: e.target.value })} aria-label="Highest pause limit, percent" />
            %
          </label>
        )}
        <p className={pageStyles.hint}>
          The most an account admin may set a campaign’s abandoned-call pause limit to, from 0.5% to 100% in steps of 0.1. Campaigns set higher run at this.
        </p>
      </fieldset>

      <div className={pageStyles.field}>
        <label htmlFor="tenant-dialling-reason">Reason for the change</label>
        <textarea
          id="tenant-dialling-reason"
          className={styles.textarea}
          rows={2}
          value={form.reason}
          onChange={(e) => set({ reason: e.target.value })}
        />
      </div>

      {problem && <div className={pageStyles.error}><ErrorText message={problem} /></div>}
      <div>
        <button type="submit" className="btn-primary" disabled={saving}>
          {saving ? 'Saving…' : 'Save changes'}
        </button>
      </div>
    </form>
  );
}
