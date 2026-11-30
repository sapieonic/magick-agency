import { useCallback, useEffect, useId, useState, type FormEvent } from 'react';
import { AlertTriangle, Check, Plug } from 'lucide-react';
import { PageHeader } from '@magick-agency/web-ui/components/PageHeader';
import { ErrorAlert } from '@magick-agency/web-ui/components/ErrorAlert';
import { EmptyState } from '@magick-agency/web-ui/components/EmptyState';
import { LoadingSpinner } from '@magick-agency/web-ui/components/LoadingSpinner';
import { ConfirmDialog } from '@magick-agency/web-ui/components/ConfirmDialog';
import { ErrorText } from '@magick-agency/web-ui/components/ErrorText';
import { useToast } from '@magick-agency/web-ui/contexts/ToastContext';
import { getErrorMessage } from '@magick-agency/web-ui/errors';
import { errorCode, errorStatus } from '../../utils/agencyErrors';
import { PageDescription } from '../../components/common/PageDescription';
import { useTenant } from '../../contexts/TenantContext';
import { useFeatureFlags } from '../../contexts/FeatureFlagsContext';
import { AUTOMATIONS_FLAG } from '../../utils/integrations/automationsFlag';
import { usePermission } from '../../hooks/usePermission';
import {
  connectIntegration,
  disconnectIntegration,
  getIntegrationLink,
  removeSigningSecret,
  rotateIntegrationKey,
  saveSigningSecret,
  verifyIntegration,
  type IntegrationWriteResult,
} from '../../api/integrations';
import type { AgencyIntegrationLink } from '../../types/integrations';
import {
  INTEGRATIONS_COPY as COPY,
  capabilityStates,
  cleanKey,
  finalRefusalMessage,
  finalRefusalOf,
  formatCheckedAt,
  keyLooksRight,
  scopeLabel,
  secretLooksRight,
  statusLabel,
} from '../../utils/integrations/integrationsCopy';
import styles from './IntegrationsSettingsPage.module.css';

/**
 * Settings › Integrations (`docs/integrations.md` §4): the account's link to MagickVoice. Not
 * connected: a key form. Connected: what MagickVoice said about the key (its integration and
 * account, the key's prefix, what it can do, when it was last checked), with Re-check, Replace key
 * and Disconnect (asked first). Not working: the server's words for why, with Try again.
 *
 * `agency.integrations.manage` (account admin). `agency_automations_enabled` is read here, not by
 * the route (MV19): off, the page says automations are not switched on and, for a link already
 * made, shows it with Disconnect only, so a saved key can always be erased (reading the link and
 * Disconnect are the two routes the flag does not gate). The key is sent once, over the form, and
 * never shown again: the page knows its prefix only.
 */

type Busy = null | 'connect' | 'verify' | 'rotate' | 'disconnect' | 'secret' | 'removeSecret';

/**
 * The link's webhook receiver (MV106–MV110): the address to paste into MagickVoice, with Copy, and
 * the signing secret MagickVoice signs its events with (a password field; once saved, only its
 * fingerprint is shown), with Replace secret and Remove secret (asked first). Saving needs the flag,
 * as a connect does; removing never does (MV19, MV109).
 */
function WebhookSection({ link, automationsOn, busy, onSave, onRemove }: {
  link: AgencyIntegrationLink;
  automationsOn: boolean;
  busy: Busy;
  onSave: (secret: string) => Promise<string | null>;
  onRemove: () => void;
}) {
  const secretId = useId();
  const [replacing, setReplacing] = useState(false);
  const [value, setValue] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<'yes' | 'failed' | null>(null);
  const { receiver_url: url, secret, previous_secret_until: previousUntil } = link.webhook;
  const showForm = automationsOn && (secret === null || replacing);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!secretLooksRight(value)) {
      setError(COPY.secretShape);
      return;
    }
    setError(null);
    const refused = await onSave(value.trim());
    if (refused) {
      setError(refused);
      return;
    }
    setValue('');
    setReplacing(false);
  };

  const copy = async () => {
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      setCopied('yes');
    } catch {
      setCopied('failed');
    }
  };

  const helpId = `${secretId}-help`;
  const errorId = `${secretId}-error`;
  return (
    <section className={styles.events} aria-labelledby={`${secretId}-title`} data-testid="integration-events">
      <h3 className={styles.subTitle} id={`${secretId}-title`}>{COPY.eventsTitle}</h3>
      <p className={styles.help}>{COPY.eventsHelp}</p>
      <dl className={styles.facts}>
        <div>
          <dt>{COPY.receiverLabel}</dt>
          <dd>
            {url ? (
              <span className={styles.receiver}>
                <code data-testid="integration-receiver-url">{url}</code>
                <button type="button" className="btn-secondary" onClick={() => void copy()} data-testid="integration-copy-receiver">
                  {copied === 'yes' ? COPY.copied : COPY.copy}
                </button>
              </span>
            ) : (
              <span data-testid="integration-receiver-missing">{COPY.receiverMissing}</span>
            )}
            {copied === 'failed' && <p className={styles.error} role="alert">{COPY.copyFailed}</p>}
          </dd>
        </div>
        <div>
          <dt>{COPY.secretLabel}</dt>
          <dd data-testid="integration-secret-state">
            {secret
              ? <>{COPY.secretSaved} ({COPY.secretFingerprint} <code>{secret.fingerprint}</code>, {formatCheckedAt(secret.set_at)})</>
              : COPY.secretNone}
            {previousUntil && <p className={styles.help} data-testid="integration-secret-previous">{COPY.secretPrevious} {formatCheckedAt(previousUntil)}.</p>}
          </dd>
        </div>
      </dl>
      {showForm ? (
        <form className={styles.form} onSubmit={(e) => void submit(e)} noValidate>
          {replacing && <p className={styles.help}>{COPY.replaceSecretHelp}</p>}
          <div className={styles.field}>
            <label htmlFor={secretId} className={styles.label}>{COPY.secretLabel}</label>
            <input
              id={secretId}
              type="password"
              className={`${styles.input} ph-no-capture ph-sensitive`}
              autoComplete="off"
              spellCheck={false}
              value={value}
              disabled={busy !== null}
              onChange={(e) => { setValue(e.target.value); setError(null); }}
              aria-describedby={error ? `${helpId} ${errorId}` : helpId}
              aria-invalid={error ? true : undefined}
              data-testid="integration-secret-input"
            />
            <p id={helpId} className={styles.help}>{COPY.secretHelp}</p>
            {error && <p id={errorId} className={styles.error} role="alert"><ErrorText message={error} /></p>}
          </div>
          <div className={styles.actions}>
            <button type="submit" className="btn-primary" disabled={busy !== null || value.trim() === ''} data-testid="integration-save-secret">
              {busy === 'secret' ? COPY.savingSecret : COPY.saveSecret}
            </button>
            {replacing && (
              <button type="button" className="btn-secondary" disabled={busy !== null} onClick={() => { setReplacing(false); setValue(''); setError(null); }}>
                {COPY.cancel}
              </button>
            )}
          </div>
        </form>
      ) : (
        secret && (
          <div className={styles.actions}>
            {automationsOn && (
              <button type="button" className="btn-secondary" disabled={busy !== null} onClick={() => setReplacing(true)} data-testid="integration-replace-secret">
                {COPY.replaceSecret}
              </button>
            )}
            <button type="button" className="btn-danger" disabled={busy !== null} onClick={onRemove} data-testid="integration-remove-secret">
              {COPY.removeSecret}
            </button>
          </div>
        )
      )}
    </section>
  );
}

function KeyField({ id, value, onChange, disabled, error }: {
  id: string;
  value: string;
  onChange: (v: string) => void;
  disabled: boolean;
  error: string | null;
}) {
  const helpId = `${id}-help`;
  const errorId = `${id}-error`;
  return (
    <div className={styles.field}>
      <label htmlFor={id} className={styles.label}>{COPY.keyLabel}</label>
      <input
        id={id}
        type="password"
        className={`${styles.input} ph-no-capture ph-sensitive`}
        autoComplete="off"
        spellCheck={false}
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        aria-describedby={error ? `${helpId} ${errorId}` : helpId}
        aria-invalid={error ? true : undefined}
        data-testid="integration-key-input"
      />
      <p id={helpId} className={styles.help}>{COPY.keyHelp}</p>
      {error && <p id={errorId} className={styles.error} role="alert"><ErrorText message={error} /></p>}
    </div>
  );
}

export default function IntegrationsSettingsPage() {
  const { tenantId, accountId } = useTenant();
  /** The workspace every write names. */
  const scope = [tenantId ?? undefined, accountId ?? undefined] as const;
  const { showToast } = useToast();
  const canManage = usePermission('agency.integrations.manage');
  const flags = useFeatureFlags();
  /** Automations on for this account: connect, re-check and Replace key are offered only then. */
  const automationsOn = flags.isEnabled(AUTOMATIONS_FLAG);
  const keyId = useId();
  const rotateId = useId();

  const [link, setLink] = useState<AgencyIntegrationLink | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  /** A read refused for a reason retrying cannot fix: its words, with no Try again. */
  const [loadFinal, setLoadFinal] = useState<string | null>(null);
  const [busy, setBusy] = useState<Busy>(null);
  const [key, setKey] = useState('');
  const [keyError, setKeyError] = useState<string | null>(null);
  const [replacing, setReplacing] = useState(false);
  const [newKey, setNewKey] = useState('');
  const [newKeyError, setNewKeyError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [confirmingSecret, setConfirmingSecret] = useState(false);

  const load = useCallback(async () => {
    if (!tenantId || !accountId || !canManage) return;
    setLoading(true);
    setLoadError(null);
    setLoadFinal(null);
    try {
      setLink((await getIntegrationLink(tenantId, accountId)).link);
    } catch (err) {
      const final = finalRefusalMessage(finalRefusalOf(errorStatus(err), errorCode(err)));
      if (final) setLoadFinal(final);
      else setLoadError(getErrorMessage(err, COPY.loadFailed));
    } finally {
      setLoading(false);
    }
  }, [tenantId, accountId, canManage]);

  useEffect(() => {
    void load();
  }, [load]);

  /** Runs one write; a refusal's words go where `onRefused` puts them. */
  const run = async (kind: Exclude<Busy, null>, call: () => Promise<IntegrationWriteResult>, onRefused: (message: string) => void) => {
    if (busy) return null;
    setBusy(kind);
    setActionError(null);
    const result = await call();
    setBusy(null);
    if (!result.ok) {
      // The link went away (or came) elsewhere: read it again, then say why.
      if (result.refusal.code === 'integration_not_found' || result.refusal.code === 'integration_already_connected'
        || result.refusal.code === 'integration_changed') void load();
      onRefused(result.refusal.message);
      return null;
    }
    return result;
  };

  const onConnect = async (e: FormEvent) => {
    e.preventDefault();
    if (!keyLooksRight(key)) {
      setKeyError(COPY.keyShape);
      return;
    }
    setKeyError(null);
    const result = await run('connect', () => connectIntegration(cleanKey(key), ...scope), setKeyError);
    if (!result) return;
    setKey('');
    setLink(result.link);
    showToast(COPY.connectedToast, 'success');
  };

  const onVerify = async () => {
    const result = await run('verify', () => verifyIntegration(...scope), setActionError);
    if (!result) return;
    setLink(result.link);
    if (result.link && result.link.status === 'connected' && !result.link.last_error) showToast(COPY.checkedOk, 'success');
  };

  const onRotate = async (e: FormEvent) => {
    e.preventDefault();
    if (!keyLooksRight(newKey)) {
      setNewKeyError(COPY.keyShape);
      return;
    }
    setNewKeyError(null);
    const result = await run('rotate', () => rotateIntegrationKey(cleanKey(newKey), ...scope), setNewKeyError);
    if (!result) return;
    setNewKey('');
    setReplacing(false);
    setLink(result.link);
    showToast(COPY.replacedToast, 'success');
  };

  const onDisconnect = async () => {
    const result = await run('disconnect', () => disconnectIntegration(...scope), setActionError);
    setConfirming(false);
    if (!result) return;
    setLink(null);
    setReplacing(false);
    showToast(COPY.disconnectedToast, 'success');
  };

  /** Save the signing secret; the refusal's words, or null when saved. */
  const onSaveSecret = async (secret: string): Promise<string | null> => {
    let refused: string | null = null;
    const result = await run('secret', () => saveSigningSecret(secret, ...scope), (m) => { refused = m; });
    if (!result) return refused ?? COPY.loadFailed;
    setLink(result.link);
    showToast(COPY.secretSavedToast, 'success');
    return null;
  };

  const onRemoveSecret = async () => {
    const result = await run('removeSecret', () => removeSigningSecret(...scope), setActionError);
    setConfirmingSecret(false);
    if (!result) return;
    setLink(result.link);
    showToast(COPY.secretRemovedToast, 'success');
  };

  // Not this reader's to manage, or a read refused for good: the reason, and nothing else.
  const blocked = canManage ? loadFinal : COPY.forbidden;
  if (blocked) {
    return (
      <div className={styles.page}>
        <PageHeader title={COPY.title} />
        <EmptyState icon={<Plug size={22} />} title={COPY.title} description={blocked} />
      </div>
    );
  }
  // The flag map fails closed: read as off, it would hide what an account that is on can do.
  if (flags.status === 'error') {
    return (
      <div className={styles.page}>
        <PageHeader title={COPY.title} />
        <ErrorAlert message={COPY.loadFailed} onRetry={flags.reload} />
      </div>
    );
  }
  if (flags.status === 'loading' || (loading && !link && !loadError)) return <LoadingSpinner />;
  if (loadError) {
    return (
      <div className={styles.page}>
        <PageHeader title={COPY.title} />
        <ErrorAlert message={loadError} onRetry={() => void load()} />
      </div>
    );
  }

  // Automations off and nothing linked: nothing to do here.
  if (!automationsOn && !link) {
    return (
      <div className={styles.page}>
        <PageHeader title={COPY.title} />
        <EmptyState icon={<Plug size={22} />} title={COPY.title} description={COPY.switchedOff} />
      </div>
    );
  }

  const failed = link?.status === 'failed';
  const passing = link && !failed && link.last_error ? link.last_error : null;

  return (
    <div className={styles.page}>
      <PageHeader title={COPY.title} />
      <PageDescription pageKey="integrations-settings" description={COPY.description} />
      {/* `ph-no-capture`: the card holds the key field while a key is pasted, and the link's ids and
          prefix after; PostHog's session capture must not record any of it. The key fields are
          also `ph-sensitive`, so autocapture never reads their value. */}
      <section className="card ph-no-capture" aria-labelledby="integration-magickvoice" data-testid="integration-magickvoice">
        <div className={styles.head}>
          <div>
            <h2 className={styles.name} id="integration-magickvoice">{COPY.mvName}</h2>
            <p className={styles.blurb}>{COPY.mvBlurb}</p>
          </div>
          <p className={styles.status} data-state={link ? link.status : 'none'} role="status" aria-live="polite" data-testid="integration-status">
            {link && !failed && <Check size={14} aria-hidden />}
            {failed && <AlertTriangle size={14} aria-hidden />}
            {statusLabel(link)}
          </p>
        </div>

        {!link && (
          <form className={styles.form} onSubmit={(e) => void onConnect(e)} noValidate>
            <KeyField id={keyId} value={key} onChange={(v) => { setKey(v); setKeyError(null); }} disabled={busy !== null} error={keyError} />
            <div className={styles.actions}>
              <button type="submit" className="btn-primary" disabled={busy !== null || key.trim() === ''} data-testid="integration-connect">
                {busy === 'connect' ? COPY.connecting : COPY.connect}
              </button>
            </div>
          </form>
        )}

        {link && (
          <>
            {!automationsOn && (
              <p className={styles.passing} data-testid="integration-switched-off">{COPY.switchedOffWithLink}</p>
            )}
            {failed && link.last_error && (
              <div className={styles.problem} role="alert" data-testid="integration-problem">
                <p>{link.last_error.message}</p>
                {automationsOn && (
                  <button type="button" className="btn-secondary" disabled={busy !== null} onClick={() => void onVerify()} data-testid="integration-try-again">
                    {busy === 'verify' ? COPY.checking : COPY.tryAgain}
                  </button>
                )}
              </div>
            )}
            {passing && (
              <p className={styles.passing} data-testid="integration-passing">{COPY.passingProblem} {passing.message}</p>
            )}
            <dl className={styles.facts} data-testid="integration-facts">
              <div><dt>{COPY.account}</dt><dd>{link.account.name}</dd></div>
              <div><dt>{COPY.integration}</dt><dd>{link.integration.name}</dd></div>
              <div><dt>{COPY.key}</dt><dd><code>{link.key_prefix}…</code></dd></div>
              <div>
                <dt>{COPY.scopes}</dt>
                <dd>
                  {link.scopes.length === 0 ? COPY.noScopes : (
                    <ul className={styles.list} data-testid="integration-scopes">
                      {link.scopes.map((s) => <li key={s}>{scopeLabel(s)}</li>)}
                    </ul>
                  )}
                </dd>
              </div>
              <div>
                <dt>{COPY.capabilities}</dt>
                <dd>
                  <ul className={styles.list} data-testid="integration-capabilities">
                    {capabilityStates(link.capabilities).map((c) => (
                      <li key={c.key} data-on={c.on}>{c.label}: {c.on ? COPY.capabilityOn : COPY.capabilityOff}</li>
                    ))}
                  </ul>
                </dd>
              </div>
              <div><dt>{COPY.lastChecked}</dt><dd data-testid="integration-checked">{formatCheckedAt(link.last_checked_at)}</dd></div>
              {link.last_verified_at && link.last_verified_at !== link.last_checked_at && (
                <div><dt>{COPY.lastWorked}</dt><dd>{formatCheckedAt(link.last_verified_at)}</dd></div>
              )}
            </dl>

            <WebhookSection
              link={link}
              automationsOn={automationsOn}
              busy={busy}
              onSave={onSaveSecret}
              onRemove={() => setConfirmingSecret(true)}
            />

            {actionError && <p className={styles.error} role="alert" data-testid="integration-action-error"><ErrorText message={actionError} /></p>}

            {replacing && automationsOn ? (
              <form className={styles.form} onSubmit={(e) => void onRotate(e)} noValidate>
                <p className={styles.help}>{COPY.replaceHelp}</p>
                <KeyField id={rotateId} value={newKey} onChange={(v) => { setNewKey(v); setNewKeyError(null); }} disabled={busy !== null} error={newKeyError} />
                <div className={styles.actions}>
                  <button type="submit" className="btn-primary" disabled={busy !== null || newKey.trim() === ''} data-testid="integration-save-key">
                    {busy === 'rotate' ? COPY.connecting : COPY.saveKey}
                  </button>
                  <button type="button" className="btn-secondary" disabled={busy !== null} onClick={() => { setReplacing(false); setNewKey(''); setNewKeyError(null); }}>
                    {COPY.cancel}
                  </button>
                </div>
              </form>
            ) : (
              <div className={styles.actions}>
                {automationsOn && !failed && (
                  <button type="button" className="btn-secondary" disabled={busy !== null} onClick={() => void onVerify()} data-testid="integration-recheck">
                    {busy === 'verify' ? COPY.checking : COPY.recheck}
                  </button>
                )}
                {automationsOn && (
                  <button type="button" className="btn-secondary" disabled={busy !== null} onClick={() => setReplacing(true)} data-testid="integration-replace">
                    {COPY.replaceKey}
                  </button>
                )}
                <button type="button" className="btn-danger" disabled={busy !== null} onClick={() => setConfirming(true)} data-testid="integration-disconnect">
                  {COPY.disconnect}
                </button>
              </div>
            )}
          </>
        )}
      </section>
      <ConfirmDialog
        open={confirming}
        title={COPY.disconnectTitle}
        message={COPY.disconnectMessage}
        confirmLabel={COPY.disconnect}
        danger
        disabled={busy !== null}
        onConfirm={() => void onDisconnect()}
        onCancel={() => setConfirming(false)}
      />
      <ConfirmDialog
        open={confirmingSecret}
        title={COPY.removeSecretTitle}
        message={COPY.removeSecretMessage}
        confirmLabel={COPY.removeSecret}
        danger
        disabled={busy !== null}
        onConfirm={() => void onRemoveSecret()}
        onCancel={() => setConfirmingSecret(false)}
      />
    </div>
  );
}
