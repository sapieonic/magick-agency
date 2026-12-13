import { useRef, useState } from 'react';
import {
  TENANT_ACCESS_REASONS,
  type TenantAccessReason,
} from '@magick-agency/contracts/api/platform/tenant-access';
import type {
  SetTenantAccessBody,
  SuperAdminTenantAccess,
  SuperAdminTenantAccessImpact,
} from '@magick-agency/contracts/api/platform/super-admin';
import { ErrorText } from '@magick-agency/web-ui/components/ErrorText';
import { Modal } from '@magick-agency/web-ui/components/Modal';
import { ConfirmDialog } from '@magick-agency/web-ui/components/ConfirmDialog';
import { getTenantAccessImpact, restoreTenantAccess, setTenantAccess } from '../../../api/super-admin';
import { TenantAccessImpact } from './TenantAccessImpact';
import {
  REASON_LABELS,
  RESTORE_CONFIRM,
  TENANT_ACCESS_AGENT_MESSAGE_MAX,
  TENANT_ACCESS_INTERNAL_NOTE_MAX,
  TENANT_ACCESS_MESSAGE_MAX,
  TENANT_ACCESS_STANDARD_AGENT_MESSAGE,
  agentMessageFor,
  counterAnnouncement,
  inferAgentMessageMode,
  messageAfterReasonChange,
  type AgentMessageMode,
} from './tenantAccessCopy';
import pageStyles from '../SATenantDetailPage.module.css';
import styles from './TenantAccess.module.css';

type Level = 'active' | 'read_only';

const errorMessage = (err: unknown, fallback: string) => (err instanceof Error ? err.message : fallback);

/**
 * The visible count is not a live region (it would be read out on every keystroke); a hidden one
 * beside it speaks only near the limit or past it.
 */
function Counter({ length, max }: { length: number; max: number }) {
  return (
    <span>
      <span className={length > max ? styles.counterOver : undefined}>
        {length.toLocaleString('en-IN')} / {max.toLocaleString('en-IN')}
      </span>
      <span className="sr-only" aria-live="polite">{counterAnnouncement(length, max)}</span>
    </span>
  );
}

/**
 * The Access tab's form (docs/tenant-access.md §8.1). The level control picks what the account should be:
 * Read-only shows the hold's fields and "Put on hold" (or "Save changes" while already on
 * hold); Active, while on hold, shows "Restore access". The parent remounts this form on every
 * saved change (keyed on `updated_at`), so its state always starts from the stored hold.
 */
export function TenantAccessForm({ tenantId, tenantName, access, onSaved }: {
  tenantId: string;
  tenantName: string;
  access: SuperAdminTenantAccess;
  onSaved: (access: SuperAdminTenantAccess, note: { campaignsPaused: number | null; restored: boolean }) => void;
}) {
  const onHold = access.level !== 'active';
  const initialMode: AgentMessageMode = onHold ? inferAgentMessageMode(access) : 'standard';

  const [level, setLevel] = useState<Level>(onHold ? 'read_only' : 'active');
  const [reason, setReason] = useState<TenantAccessReason | ''>(access.reason ?? '');
  const [message, setMessage] = useState(access.message ?? '');
  // A hold's own text counts as written: a new reason never replaces it unless it is still
  // the old reason's default.
  const [messageTouched, setMessageTouched] = useState(access.message !== null);
  const [agentMode, setAgentMode] = useState<AgentMessageMode>(initialMode);
  const [customAgent, setCustomAgent] = useState(initialMode === 'custom' ? access.agent_message ?? '' : '');
  const [internalNote, setInternalNote] = useState(access.internal_note ?? '');
  const [restoreNote, setRestoreNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [confirmHold, setConfirmHold] = useState(false);
  const [impact, setImpact] = useState<SuperAdminTenantAccessImpact | null>(null);
  const [impactLoading, setImpactLoading] = useState(false);
  const [impactError, setImpactError] = useState<string | null>(null);
  const impactSequence = useRef(0);
  const [confirmRestore, setConfirmRestore] = useState(false);
  const levelRefs = useRef<Partial<Record<Level, HTMLButtonElement | null>>>({});

  const loadImpact = async () => {
    const seq = ++impactSequence.current;
    setImpact(null);
    setImpactError(null);
    setImpactLoading(true);
    try {
      const res = await getTenantAccessImpact(tenantId);
      if (seq === impactSequence.current) setImpact(res);
    } catch (err) {
      if (seq === impactSequence.current) setImpactError(errorMessage(err, 'Failed to load'));
    } finally {
      if (seq === impactSequence.current) setImpactLoading(false);
    }
  };

  const onReasonChange = (next: TenantAccessReason) => {
    setMessage(messageAfterReasonChange({
      message, touched: messageTouched, previousReason: reason === '' ? null : reason, nextReason: next,
    }));
    setReason(next);
    setError(null);
  };

  const messageLength = message.trim().length;
  const customLength = customAgent.trim().length;
  const noteLength = internalNote.trim().length;

  /** The first thing wrong with the hold's fields, in the order they sit on the form. */
  const problem = (): string | null => {
    if (reason === '') return 'Choose a reason.';
    if (messageLength === 0) return 'Enter the message to supervisors and admins.';
    if (messageLength > TENANT_ACCESS_MESSAGE_MAX) {
      return `The message to supervisors and admins is longer than ${TENANT_ACCESS_MESSAGE_MAX} characters.`;
    }
    // Same as above sends the staff message to agents, whose limit is shorter.
    if (agentMode === 'same' && messageLength > TENANT_ACCESS_AGENT_MESSAGE_MAX) {
      return `Agents' message can be at most ${TENANT_ACCESS_AGENT_MESSAGE_MAX} characters. `
        + 'Shorten the message or write a separate one for agents.';
    }
    if (agentMode === 'custom' && customLength === 0) return 'Enter the message to agents, or choose another option.';
    if (agentMode === 'custom' && customLength > TENANT_ACCESS_AGENT_MESSAGE_MAX) {
      return `The message to agents is longer than ${TENANT_ACCESS_AGENT_MESSAGE_MAX} characters.`;
    }
    if (noteLength > TENANT_ACCESS_INTERNAL_NOTE_MAX) {
      return `The internal note is longer than ${TENANT_ACCESS_INTERNAL_NOTE_MAX.toLocaleString('en-IN')} characters.`;
    }
    return null;
  };

  const body = (): SetTenantAccessBody => ({
    level: 'read_only',
    reason: reason as TenantAccessReason,
    message: message.trim(),
    agent_message: agentMessageFor(agentMode, message, customAgent),
    internal_note: internalNote.trim() === '' ? null : internalNote.trim(),
  });

  // While on hold, "Save changes" is live only when something would change.
  const dirty = !onHold || (() => {
    const b = body();
    return b.reason !== access.reason
      || b.message !== access.message
      || b.agent_message !== access.agent_message
      || b.internal_note !== access.internal_note;
  })();

  const submitHold = async () => {
    setSaving(true);
    setError(null);
    try {
      const res = await setTenantAccess(tenantId, body());
      setConfirmHold(false);
      onSaved(res.access, { campaignsPaused: onHold ? null : res.campaigns_paused.length, restored: false });
    } catch (err) {
      setConfirmHold(false);
      setError(errorMessage(err, 'Failed to save the hold'));
    } finally {
      setSaving(false);
    }
  };

  const onHoldSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const p = problem();
    if (p) { setError(p); return; }
    if (onHold) { void submitHold(); return; }
    setConfirmHold(true);
    void loadImpact();
  };

  const submitRestore = async () => {
    setConfirmRestore(false);
    setSaving(true);
    setError(null);
    try {
      const note = restoreNote.trim();
      const res = await restoreTenantAccess(tenantId, { internal_note: note === '' ? null : note });
      onSaved(res.access, { campaignsPaused: null, restored: true });
    } catch (err) {
      setError(errorMessage(err, 'Failed to restore access'));
    } finally {
      setSaving(false);
    }
  };

  const levelRadio = (value: Level, label: string) => (
    <button
      type="button"
      role="radio"
      aria-checked={level === value}
      tabIndex={level === value ? 0 : -1}
      ref={(el) => { levelRefs.current[value] = el; }}
      className={styles.seg}
      onClick={() => { setLevel(value); setError(null); }}
      onKeyDown={(e) => {
        if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) {
          e.preventDefault();
          // A radiogroup's arrows move focus with the selection, so focus stays on the checked radio.
          const next: Level = level === 'active' ? 'read_only' : 'active';
          setLevel(next);
          levelRefs.current[next]?.focus();
        }
      }}
    >
      {label}
    </button>
  );

  return (
    <div className={`${pageStyles.form} ${styles.form}`}>
      <div className={pageStyles.field}>
        <span id="tenant-access-level-label" className={pageStyles.hint}>Access level</span>
        <div role="radiogroup" aria-labelledby="tenant-access-level-label" className={styles.segmented}>
          {levelRadio('active', 'Active')}
          {levelRadio('read_only', 'Read-only')}
        </div>
      </div>

      {level === 'active' && !onHold && (
        <p className={pageStyles.hint}>
          This account has full access. Choose Read-only to put it on hold: its users can still sign in,
          view and export their data, but no calls are dialled and nothing can be changed.
        </p>
      )}

      {level === 'active' && onHold && (
        <div className={pageStyles.form}>
          <p className={pageStyles.hint}>
            Restoring gives the account full access again. Campaigns paused by the hold stay paused until a
            supervisor resumes them.
          </p>
          <div className={pageStyles.field}>
            <label htmlFor="tenant-access-restore-note">Note (optional)</label>
            <textarea
              id="tenant-access-restore-note"
              className={styles.textarea}
              rows={2}
              value={restoreNote}
              onChange={(e) => setRestoreNote(e.target.value)}
            />
            <div className={styles.fieldFoot}>
              <span>Only super-admins see this.</span>
              <Counter length={restoreNote.trim().length} max={TENANT_ACCESS_INTERNAL_NOTE_MAX} />
            </div>
          </div>
          {error && <div className={pageStyles.error}><ErrorText message={error} /></div>}
          <div className={styles.actions}>
            <button
              type="button"
              className="btn-primary"
              disabled={saving || restoreNote.trim().length > TENANT_ACCESS_INTERNAL_NOTE_MAX}
              onClick={() => setConfirmRestore(true)}
            >
              {saving ? 'Restoring...' : 'Restore access'}
            </button>
          </div>
        </div>
      )}

      {level === 'read_only' && (
        <form className={pageStyles.form} onSubmit={onHoldSubmit} noValidate>
          <div className={pageStyles.field}>
            <label htmlFor="tenant-access-reason">Reason</label>
            <select
              id="tenant-access-reason"
              value={reason}
              onChange={(e) => onReasonChange(e.target.value as TenantAccessReason)}
            >
              <option value="" disabled>Choose a reason...</option>
              {TENANT_ACCESS_REASONS.map((r) => <option key={r} value={r}>{REASON_LABELS[r]}</option>)}
            </select>
          </div>

          <div className={pageStyles.field}>
            <label htmlFor="tenant-access-message">Message to supervisors and admins</label>
            <textarea
              id="tenant-access-message"
              className={styles.textarea}
              rows={4}
              value={message}
              onChange={(e) => { setMessage(e.target.value); setMessageTouched(true); setError(null); }}
            />
            <div className={styles.fieldFoot}>
              <span>Shown to the tenant&apos;s users in a banner. Choosing a reason fills it in; edit it as you need.</span>
              <Counter length={messageLength} max={TENANT_ACCESS_MESSAGE_MAX} />
            </div>
          </div>

          <fieldset className={styles.radios}>
            <legend>Message to agents</legend>
            <label className={styles.radioLabel}>
              <input
                type="radio"
                name="tenant-access-agent-mode"
                checked={agentMode === 'standard'}
                onChange={() => { setAgentMode('standard'); setError(null); }}
              />
              <span>
                Standard
                <span className={styles.radioSub}>{TENANT_ACCESS_STANDARD_AGENT_MESSAGE}</span>
              </span>
            </label>
            <label className={styles.radioLabel}>
              <input
                type="radio"
                name="tenant-access-agent-mode"
                checked={agentMode === 'same'}
                onChange={() => { setAgentMode('same'); setError(null); }}
              />
              <span>Same as above</span>
            </label>
            <label className={styles.radioLabel}>
              <input
                type="radio"
                name="tenant-access-agent-mode"
                checked={agentMode === 'custom'}
                onChange={() => { setAgentMode('custom'); setError(null); }}
              />
              <span>Custom</span>
            </label>
          </fieldset>

          {agentMode === 'custom' && (
            <div className={pageStyles.field}>
              <label htmlFor="tenant-access-agent-message">Custom message to agents</label>
              <textarea
                id="tenant-access-agent-message"
                className={styles.textarea}
                rows={2}
                value={customAgent}
                onChange={(e) => { setCustomAgent(e.target.value); setError(null); }}
              />
              <div className={styles.fieldFoot}>
                <span />
                <Counter length={customLength} max={TENANT_ACCESS_AGENT_MESSAGE_MAX} />
              </div>
            </div>
          )}

          <div className={pageStyles.field}>
            <label htmlFor="tenant-access-internal-note">Internal note</label>
            <textarea
              id="tenant-access-internal-note"
              className={styles.textarea}
              rows={3}
              value={internalNote}
              onChange={(e) => { setInternalNote(e.target.value); setError(null); }}
            />
            <div className={styles.fieldFoot}>
              <span>Only super-admins see this.</span>
              <Counter length={noteLength} max={TENANT_ACCESS_INTERNAL_NOTE_MAX} />
            </div>
          </div>

          {error && <div className={pageStyles.error}><ErrorText message={error} /></div>}

          <div className={styles.actions}>
            <button type="submit" className={onHold ? 'btn-primary' : 'btn-danger'} disabled={saving || !dirty}>
              {saving ? 'Saving...' : onHold ? 'Save changes' : 'Put on hold'}
            </button>
          </div>
        </form>
      )}

      <Modal
        open={confirmHold}
        onClose={() => { impactSequence.current += 1; setConfirmHold(false); }}
        title={`Put ${tenantName} on hold?`}
        subtitle="Its users can still sign in, view and export their data."
        footer={
          <>
            <button
              type="button"
              className="btn-secondary"
              onClick={() => { impactSequence.current += 1; setConfirmHold(false); }}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn-danger"
              disabled={saving || impactLoading}
              onClick={() => void submitHold()}
            >
              {saving ? 'Saving...' : 'Put on hold'}
            </button>
          </>
        }
      >
        <TenantAccessImpact
          impact={impact}
          loading={impactLoading}
          error={impactError}
          onRetry={() => void loadImpact()}
        />
      </Modal>

      <ConfirmDialog
        open={confirmRestore}
        title="Restore access"
        message={RESTORE_CONFIRM}
        confirmLabel="Restore access"
        onConfirm={() => void submitRestore()}
        onCancel={() => setConfirmRestore(false)}
      />
    </div>
  );
}
