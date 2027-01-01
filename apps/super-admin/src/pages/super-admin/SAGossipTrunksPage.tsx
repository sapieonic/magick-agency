import { useCallback, useEffect, useState } from 'react';
import { Pencil, Plus, Power, RefreshCw, Send, Trash2 } from 'lucide-react';
import type { GossipTrunk, GossipTrunksResponse, GossipTrunkSyncResponse } from '@magick-agency/contracts/api/platform/super-admin-gossip-trunks';
import { ConfirmDialog } from '@magick-agency/web-ui/components/ConfirmDialog';
import { EmptyState } from '@magick-agency/web-ui/components/EmptyState';
import { ErrorAlert } from '@magick-agency/web-ui/components/ErrorAlert';
import { LoadingSpinner } from '@magick-agency/web-ui/components/LoadingSpinner';
import { PageHeader } from '@magick-agency/web-ui/components/PageHeader';
import { StatusBadge } from '@magick-agency/web-ui/components/StatusBadge';
import { deleteGossipTrunk, listGossipTrunks, sendGossipTrunksAgain, updateGossipTrunk } from '../../api/super-admin';
import { useSuperAdminTenants } from '../../hooks/useSuperAdminTenants';
import { operatorCarrierName } from '../../utils/carrierName';
import { formatDateTime } from '../../utils/operatorCopy';
import { edgeProblemText, TRUNK_TONE_COLOR, trunkStatusText } from '../../utils/trunkStatus';
import { TrunkFormModal } from './gossip-trunks/TrunkFormModal';
import styles from './SAGossipTrunksPage.module.css';

/**
 * The SIP trunks numbers go out on (docs/gossip.md GS2, GS7). A trunk's status is read when the
 * page is opened or refreshed; nothing polls. Numbers are put on a trunk under Phone numbers.
 */

function sentText(r: GossipTrunkSyncResponse): string {
  switch (r.outcome) {
    case 'complete':
      return r.problems === 0
        ? 'All trunks were sent.'
        : `Sent. ${r.problems === 1 ? '1 trunk has' : `${r.problems} trunks have`} a problem: see its status below.`;
    case 'running': return 'Still sending. Refresh in a little while.';
    case 'stopped': return 'Trunks are not being sent from this server right now.';
    default: return 'The trunks could not be sent. They are tried again soon.';
  }
}

type Confirm = { kind: 'off' | 'delete'; trunk: GossipTrunk };

export default function SAGossipTrunksPage() {
  const { tenants, loading: tenantsLoading } = useSuperAdminTenants();
  const [data, setData] = useState<GossipTrunksResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  /** The form is open: on a trunk, or null to add one. */
  const [form, setForm] = useState<{ trunk: GossipTrunk | null } | null>(null);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setData(await listGossipTrunks());
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load SIP trunks');
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  /** One action at a time, then the list again; a refusal is shown and stays. */
  const run = async (action: () => Promise<string | null>) => {
    setBusy(true);
    setNotice(null);
    let failed: string | null = null;
    try {
      setNotice(await action());
    } catch (err) {
      failed = err instanceof Error && err.message ? err.message : 'That did not work. Try again.';
    }
    setConfirm(null);
    await load();
    if (failed) setError(failed);
    setBusy(false);
  };

  const turn = (t: GossipTrunk, enabled: boolean) => run(async () => {
    await updateGossipTrunk(t.id, { label: t.label, enabled, settings: t.settings, expected_updated_at: t.updated_at });
    return null;
  });

  if (!data) return loading ? <LoadingSpinner size="lg" /> : <ErrorAlert message={error ?? 'Failed to load SIP trunks'} onRetry={load} />;

  const { configured, edge, trunks } = data;
  const edgeProblem = edge ? edgeProblemText(edge) : null;

  return (
    <div>
      <PageHeader
        title="SIP Trunks"
        subtitle={`The trunks ${operatorCarrierName('gossip')} numbers go out on. Put a number on a trunk under Phone numbers.`}
        badge={trunks.length}
        actions={
          <>
            <button className="btn-secondary" onClick={() => { setNotice(null); void load(); }} disabled={loading || busy}><RefreshCw size={16} /> Refresh</button>
            {configured && (
              <>
                <button className="btn-secondary" disabled={busy} onClick={() => void run(async () => sentText(await sendGossipTrunksAgain()))}>
                  <Send size={16} /> Send again
                </button>
                <button className="btn-primary" onClick={() => setForm({ trunk: null })}><Plus size={16} /> Add trunk</button>
              </>
            )}
          </>
        }
      />

      {error && <ErrorAlert message={error} />}
      {!configured && (
        <p className={styles.notice} data-testid="not-configured">
          SIP trunks are not set up on this server, so nothing here can be changed or used. Set the GOSSIP_ settings and restart the server.
        </p>
      )}
      {edgeProblem && <p className={styles.warning} role="alert" data-testid="edge-problem">{edgeProblem}</p>}
      {notice && <p className={styles.notice} role="status">{notice}</p>}

      {trunks.length === 0 ? (
        <EmptyState title="No SIP trunks" description={configured ? 'Add a trunk to get started.' : ''} />
      ) : (
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <thead>
              <tr><th>Name</th><th>Server</th><th>Used by</th><th>Numbers</th><th>Status</th><th>Calls now</th><th aria-label="Actions" /></tr>
            </thead>
            <tbody>
              {trunks.map((t) => {
                const said = trunkStatusText(t);
                return (
                  <tr key={t.id}>
                    <td className={styles.name}>{t.label}</td>
                    <td className={`${styles.mono} ${styles.server}`}>{`${t.settings.host}:${t.settings.port}`}</td>
                    <td>{t.tenant_id ? `Only ${t.tenant_name ?? t.tenant_id}${t.tenant_deleted ? ', deleted' : ''}` : 'All tenants'}</td>
                    <td>{t.number_count}</td>
                    <td className={styles.status}>
                      {configured
                        ? <StatusBadge label={said.label} color={TRUNK_TONE_COLOR[said.tone]} status={said.tone} />
                        : '—'}
                      {configured && said.hint && <p className={styles.help}>{said.hint}</p>}
                    </td>
                    <td>{t.status.active_calls ?? '—'}</td>
                    <td>
                      {configured && (
                        <div className={styles.actions}>
                          <button className="btn-secondary" disabled={busy} onClick={() => setForm({ trunk: t })} aria-label={`Edit ${t.label}`}><Pencil size={14} /> Edit</button>
                          {!t.tenant_deleted && (
                            <button
                              className="btn-secondary"
                              disabled={busy}
                              aria-label={`Turn ${t.enabled ? 'off' : 'on'} ${t.label}`}
                              onClick={() => { if (t.enabled) setConfirm({ kind: 'off', trunk: t }); else void turn(t, true); }}
                            >
                              <Power size={14} /> {t.enabled ? 'Turn off' : 'Turn on'}
                            </button>
                          )}
                          <button
                            className={`btn-secondary ${styles.dangerBtn}`}
                            disabled={busy || t.number_count > 0}
                            title={t.number_count > 0 ? 'Move or delete its numbers first' : undefined}
                            aria-label={`Delete ${t.label}`}
                            onClick={() => setConfirm({ kind: 'delete', trunk: t })}
                          >
                            <Trash2 size={14} /> Delete
                          </button>
                        </div>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {edge?.last_synced_at && <p className={styles.help}>{`Last sent and checked: ${formatDateTime(edge.last_synced_at)}`}</p>}

      {form && (
        <TrunkFormModal
          key={form.trunk?.id ?? 'new'}
          trunk={form.trunk}
          tenants={tenants}
          tenantsLoading={tenantsLoading}
          storeAvailable={data.store_available}
          onClose={() => setForm(null)}
          onSaved={() => {
            setForm(null);
            setNotice('Saved. Refresh in a minute to see whether the trunk answers. If the server or port is new, ask for the firewalls to be changed too.');
            void load();
          }}
        />
      )}
      <ConfirmDialog
        open={confirm !== null}
        title={confirm?.kind === 'delete' ? 'Delete trunk?' : 'Turn trunk off?'}
        message={confirm?.kind === 'delete'
          ? `“${confirm.trunk.label}” and its saved password are deleted. This cannot be undone.`
          : `No new calls can go out from the numbers on “${confirm?.trunk.label ?? ''}” until it is turned on again. Calls already in progress go on. Running campaigns with no other number pause after a few tries, and their supervisors must resume them after you turn it on.`}
        confirmLabel={confirm?.kind === 'delete' ? 'Delete' : 'Turn off'}
        danger
        disabled={busy}
        onConfirm={() => {
          if (!confirm) return;
          const { kind, trunk } = confirm;
          void (kind === 'off' ? turn(trunk, false) : run(async () => { await deleteGossipTrunk(trunk.id); return null; }));
        }}
        onCancel={() => setConfirm(null)}
      />
    </div>
  );
}
