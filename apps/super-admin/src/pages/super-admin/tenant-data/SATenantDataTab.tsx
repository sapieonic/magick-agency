import { useCallback, useState, type FormEvent } from 'react';
import { Database, Eraser } from 'lucide-react';
import type { SuperAdminTenantRetention } from '@magick-agency/contracts/api/platform/super-admin';
import { ERASURE_IN_PROGRESS_TEXT, erasureSummary } from '@magick-agency/web-ui/customerErasure';
import { LoadingSpinner } from '@magick-agency/web-ui/components/LoadingSpinner';
import { ErrorAlert } from '@magick-agency/web-ui/components/ErrorAlert';
import { ErrorText } from '@magick-agency/web-ui/components/ErrorText';
import { ConfirmDialog } from '@magick-agency/web-ui/components/ConfirmDialog';
import { ErasureDncChoice } from '@magick-agency/web-ui/components/ErasureDncChoice';
import { useAsyncResource } from '@magick-agency/web-ui/hooks/useAsyncResource';
import { SuperAdminApiError, eraseTenantNumber, getTenantRetention, setTenantRetention } from '../../../api/super-admin';
import { formatDateTime } from '../../../utils/operatorCopy';
import pageStyles from '../SATenantDetailPage.module.css';

/** An E.164 number: `+` and 8 to 15 digits, as the server checks it. */
const E164 = /^\+[1-9][0-9]{7,14}$/;

function errorText(err: unknown, fallback: string): string {
  if (err instanceof SuperAdminApiError && err.statusCode === 409) {
    return ERASURE_IN_PROGRESS_TEXT;
  }
  return err instanceof Error ? err.message : fallback;
}

/**
 * The tenant page's Data tab (docs/security.md §6): how long the tenant's customer data is kept
 * (its own period, or the deployment's; SEC100, SEC111), and erasing one number's data across the
 * tenant on the customer's request (SEC111–SEC116), behind a confirm that asks whether to block it
 * for good too (SEC113).
 */
export function SATenantDataTab({ tenantId, tenantName }: { tenantId: string; tenantName: string }) {
  const fetchRetention = useCallback(() => getTenantRetention(tenantId), [tenantId]);
  const { data, loading, error, reload } = useAsyncResource<SuperAdminTenantRetention | null>(fetchRetention, {
    initialData: null,
    errorMessage: 'Failed to load the retention period',
  });
  const [saved, setSaved] = useState<SuperAdminTenantRetention | null>(null);
  const retention = saved ?? data;

  const [mode, setMode] = useState<'deployment' | 'own' | null>(null);
  const [days, setDays] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveNote, setSaveNote] = useState<string | null>(null);

  const [phone, setPhone] = useState('');
  const [confirmErase, setConfirmErase] = useState(false);
  const [addToDnc, setAddToDnc] = useState(true);
  const [erasing, setErasing] = useState(false);
  const [eraseError, setEraseError] = useState<string | null>(null);
  const [eraseNote, setEraseNote] = useState<string | null>(null);

  if (loading && !retention) return <LoadingSpinner size="sm" />;
  if (error && !retention) return <ErrorAlert message={error} onRetry={() => void reload()} />;
  if (!retention) return null;

  const shownMode = mode ?? (retention.retention_days === null ? 'deployment' : 'own');
  const shownDays = mode === null ? String(retention.retention_days ?? retention.deployment_days) : days;
  const parsedDays = Number(shownDays);
  const daysValid = Number.isInteger(parsedDays) && parsedDays >= retention.min_days && parsedDays <= retention.max_days;

  async function save(e: FormEvent) {
    e.preventDefault();
    if (shownMode === 'own' && !daysValid) return;
    setSaving(true);
    setSaveError(null);
    setSaveNote(null);
    try {
      const next = await setTenantRetention(tenantId, { retention_days: shownMode === 'own' ? parsedDays : null });
      setSaved(next);
      setMode(null);
      setSaveNote(`Saved. Customer data is now kept for ${next.effective_days} days; the next daily purge applies it.`);
    } catch (err) {
      setSaveError(errorText(err, 'Could not save the retention period'));
    } finally {
      setSaving(false);
    }
  }

  async function erase() {
    setConfirmErase(false);
    setErasing(true);
    setEraseError(null);
    setEraseNote(null);
    try {
      const answer = await eraseTenantNumber(tenantId, { phone_e164: phone.trim(), add_to_dnc: addToDnc });
      setEraseNote(erasureSummary(answer));
      setPhone('');
    } catch (err) {
      setEraseError(errorText(err, 'Could not erase the number'));
    } finally {
      setErasing(false);
    }
  }

  const phoneValid = E164.test(phone.trim());

  return (
    <>
      <div className={pageStyles.section}>
        <div className={pageStyles.sectionHeader}>
          <h2><Database size={18} /> Data retention</h2>
        </div>
        <p className={pageStyles.hint} data-testid="tenant-retention-summary">
          Calls, roster rows, recordings, transcripts and analyses are deleted {retention.effective_days} days after
          they settle.{' '}
          {retention.retention_days === null
            ? `This follows the deployment's period (${retention.deployment_days} days).`
            : `This organisation's own period, set ${formatDateTime(retention.updated_at)} by ${retention.updated_by?.email ?? 'a removed super-admin'}.`}
        </p>
        <form className={pageStyles.form} onSubmit={(e) => void save(e)} noValidate>
          <div className={pageStyles.field}>
            <label className={pageStyles.checkboxLabel}>
              <input
                type="radio"
                name="retention-mode"
                checked={shownMode === 'deployment'}
                onChange={() => { setMode('deployment'); setDays(shownDays); }}
              />
              Follow the deployment&apos;s period ({retention.deployment_days} days)
            </label>
            <label className={pageStyles.checkboxLabel}>
              <input
                type="radio"
                name="retention-mode"
                checked={shownMode === 'own'}
                onChange={() => { setMode('own'); setDays(shownDays); }}
              />
              Keep this organisation&apos;s data for its own period
            </label>
          </div>
          {shownMode === 'own' && (
            <div className={pageStyles.field}>
              <label htmlFor="tenant-retention-days">Days ({retention.min_days} to {retention.max_days})</label>
              <input
                id="tenant-retention-days"
                type="number"
                min={retention.min_days}
                max={retention.max_days}
                value={shownDays}
                onChange={(e) => { setMode('own'); setDays(e.target.value); }}
              />
              {!daysValid && <span className={pageStyles.hint}>Enter whole days from {retention.min_days} to {retention.max_days}.</span>}
            </div>
          )}
          <p className={pageStyles.hint}>A shorter period deletes more customer data at the next daily purge. It cannot be undone.</p>
          {saveError && <div className={pageStyles.error}><ErrorText message={saveError} /></div>}
          {saveNote && <div className={pageStyles.success} role="status">{saveNote}</div>}
          <div>
            <button type="submit" className="btn-primary" disabled={saving || mode === null || (shownMode === 'own' && !daysValid)}>
              {saving ? 'Saving...' : 'Save period'}
            </button>
          </div>
        </form>
      </div>

      <div className={pageStyles.section}>
        <div className={pageStyles.sectionHeader}>
          <h2><Eraser size={18} /> Erase a number</h2>
        </div>
        <p className={pageStyles.hint}>
          When a customer asks for their data to be erased: deletes every roster row, call, recording link, transcript,
          analysis and voicemail with this number in every account of {tenantName}. You choose whether the number also
          goes on the Do Not Call list.
        </p>
        <form className={pageStyles.form} onSubmit={(e) => { e.preventDefault(); if (phoneValid) { setAddToDnc(true); setConfirmErase(true); } }} noValidate>
          <div className={pageStyles.field}>
            <label htmlFor="tenant-erase-phone">Number, with country code (for example +919876543210)</label>
            <input id="tenant-erase-phone" value={phone} onChange={(e) => setPhone(e.target.value)} autoComplete="off" />
          </div>
          {eraseError && <div className={pageStyles.error}><ErrorText message={eraseError} /></div>}
          {eraseNote && <div className={pageStyles.success} role="status">{eraseNote}</div>}
          <div>
            <button type="submit" className="btn-danger" disabled={erasing || !phoneValid}>
              {erasing ? 'Erasing...' : 'Erase this number'}
            </button>
          </div>
        </form>
      </div>

      <ConfirmDialog
        open={confirmErase}
        title="Erase this number's data?"
        message={`Every roster row, call, recording link, transcript, analysis and voicemail with ${phone.trim()} in ${tenantName} will be deleted. This cannot be undone.`}
        confirmLabel="Erase"
        danger
        onConfirm={() => void erase()}
        onCancel={() => setConfirmErase(false)}
      >
        <ErasureDncChoice checked={addToDnc} onChange={setAddToDnc} />
      </ConfirmDialog>
    </>
  );
}
