import { useEffect, useRef, useState } from 'react';
import type { GossipTrunk, GossipTrunkError, GossipTrunkSettings } from '@magick-agency/contracts/api/platform/super-admin-gossip-trunks';
import { Modal } from '@magick-agency/web-ui/components/Modal';
import { ErrorText } from '@magick-agency/web-ui/components/ErrorText';
import { createGossipTrunk, updateGossipTrunk } from '../../../api/super-admin';
import { AdvancedSection } from '../../../components/common';
import { TenantPicker } from '../../../components/super-admin/TenantPicker';
import type { SearchableTenant } from '../../../utils/tenant-search';
import styles from '../SAGossipTrunksPage.module.css';

/**
 * Add or edit a SIP trunk (docs/gossip.md §2). Numbers stay text while typed; the server judges
 * every setting. The password is only ever sent: an edit keeps the stored one while the field is
 * empty, except when what it is used for changes (server, port, transport, username, realm): then it
 * is asked for again.
 */
interface FormState {
  label: string;
  tenant_id: string;
  enabled: boolean;
  host: string;
  port: string;
  transport: GossipTrunkSettings['transport'];
  mode: 'ip' | 'digest';
  username: string;
  realm: string;
  password: string;
  register: boolean;
  expires_s: string;
  contact_user: string;
  number_format: GossipTrunkSettings['number_format'];
  country_code: string;
  caller_id_header: GossipTrunkSettings['caller_id_header'];
  prefixes: string;
  max_channels: string;
  cps: string;
  probe: boolean;
  interval_s: string;
}

const NEW_TRUNK: FormState = {
  label: '', tenant_id: '', enabled: true, host: '', port: '5060', transport: 'udp', mode: 'digest', username: '', realm: '', password: '',
  register: false, expires_s: '3600', contact_user: '', number_format: 'e164_plus', country_code: '91', caller_id_header: 'from',
  prefixes: '+91', max_channels: '10', cps: '1', probe: true, interval_s: '30',
};

function formOf(t: GossipTrunk): FormState {
  const s = t.settings;
  return {
    label: t.label, tenant_id: t.tenant_id ?? '', enabled: t.enabled, host: s.host, port: String(s.port), transport: s.transport,
    mode: s.auth.mode, username: s.auth.username ?? '', realm: s.auth.realm ?? '', password: '',
    register: s.register.enabled, expires_s: String(s.register.expires_s ?? 3600), contact_user: s.register.contact_user ?? '',
    number_format: s.number_format, country_code: s.country_code, caller_id_header: s.caller_id_header,
    prefixes: s.allowed_prefixes.join(', '), max_channels: String(s.max_channels), cps: String(s.cps),
    probe: s.options.enabled, interval_s: String(s.options.interval_s),
  };
}

function settingsOf(f: FormState): GossipTrunkSettings {
  const digest = f.mode === 'digest';
  return {
    host: f.host.trim(),
    port: Number(f.port),
    transport: f.transport,
    auth: digest
      ? { mode: 'digest', username: f.username.trim(), ...(f.realm.trim() ? { realm: f.realm.trim() } : {}) }
      : { mode: 'ip' },
    register: digest && f.register
      ? { enabled: true, expires_s: Number(f.expires_s), ...(f.contact_user.trim() ? { contact_user: f.contact_user.trim() } : {}) }
      : { enabled: false },
    number_format: f.number_format,
    country_code: f.country_code.trim(),
    caller_id_header: f.caller_id_header,
    allowed_prefixes: f.prefixes.split(/[\s,]+/).filter(Boolean),
    max_channels: Number(f.max_channels),
    cps: Number(f.cps),
    options: { enabled: f.probe, interval_s: Number(f.interval_s) },
  };
}

const AS_TOLD = 'Leave this as it is unless the provider tells you.';

/** Every problem the server named, one a line; else its message. */
function problemsOf(err: unknown): string[] {
  const body = (err as { details?: unknown } | null)?.details as Partial<GossipTrunkError> | undefined;
  const said = Array.isArray(body?.details) ? [...new Set(body.details.map((d) => d.message))] : [];
  if (said.length > 0) return said;
  return [err instanceof Error && err.message ? err.message : 'Failed to save the trunk'];
}

export function TrunkFormModal({ trunk, tenants, tenantsLoading, storeAvailable, onClose, onSaved }: {
  /** The trunk to edit; null adds one. */
  trunk: GossipTrunk | null;
  tenants: SearchableTenant[];
  tenantsLoading: boolean;
  storeAvailable: boolean;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [form, setForm] = useState<FormState>(() => (trunk ? formOf(trunk) : NEW_TRUNK));
  const [saving, setSaving] = useState(false);
  const [problems, setProblems] = useState<string[]>([]);
  // They are listed below a long form: brought into view, or a refused save looks like nothing happened.
  const problemsRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (problems.length === 0) return;
    problemsRef.current?.scrollIntoView?.({ block: 'nearest' });
    problemsRef.current?.focus({ preventScroll: true });
  }, [problems]);
  const set = <K extends keyof FormState>(key: K, value: FormState[K]) => setForm((f) => ({ ...f, [key]: value }));

  const digest = form.mode === 'digest';
  const old = trunk?.settings;
  const keepsPassword = trunk?.password_set === true
    && old?.host.toLowerCase() === form.host.trim().toLowerCase()
    && old.port === Number(form.port)
    && old.transport === form.transport
    && old.auth.username === form.username.trim()
    && (old.auth.realm ?? '') === form.realm.trim();

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setProblems([]);
    const body = {
      label: form.label.trim(),
      enabled: form.enabled,
      settings: settingsOf(form),
      ...(digest && form.password !== '' ? { password: form.password } : {}),
    };
    try {
      if (trunk) await updateGossipTrunk(trunk.id, { ...body, expected_updated_at: trunk.updated_at });
      else await createGossipTrunk({ ...body, tenant_id: form.tenant_id || null });
      onSaved();
    } catch (err) {
      setProblems(problemsOf(err));
    } finally {
      setSaving(false);
    }
  };

  const text = (key: 'label' | 'host' | 'username' | 'realm' | 'contact_user' | 'country_code' | 'prefixes', label: string, props: React.InputHTMLAttributes<HTMLInputElement> = {}, help?: string) => (
    <div className={styles.field}>
      <label htmlFor={`trunk-${key}`}>{label}</label>
      <input id={`trunk-${key}`} value={form[key]} onChange={(e) => set(key, e.target.value)} autoComplete="off" spellCheck={false} {...props} />
      {help && <p className={styles.help}>{help}</p>}
    </div>
  );
  const number = (key: 'port' | 'expires_s' | 'max_channels' | 'cps' | 'interval_s', label: string, min: number, max: number, step: number | 'any' = 1, help?: string) => (
    <div className={styles.field}>
      <label htmlFor={`trunk-${key}`}>{label}</label>
      <input id={`trunk-${key}`} type="number" min={min} max={max} step={step} value={form[key]} onChange={(e) => set(key, e.target.value)} required />
      {help && <p className={styles.help}>{help}</p>}
    </div>
  );

  return (
    <Modal
      open
      onClose={onClose}
      title={trunk ? 'Edit SIP trunk' : 'Add SIP trunk'}
      footer={
        <>
          <button type="button" className="btn-secondary" onClick={onClose}>Cancel</button>
          <button type="submit" form="trunk-form" className="btn-primary" disabled={saving}>{saving ? 'Saving…' : 'Save'}</button>
        </>
      }
    >
      <form id="trunk-form" onSubmit={submit} className={styles.form} autoComplete="off">
        <p className={styles.notice} data-testid="firewall-hint">
          Saving here does not open any firewall. A person must also allow the trunk’s server on our side, and the provider must allow our address on theirs.
        </p>
        {text('label', 'Name', { required: true, maxLength: 100, placeholder: 'e.g. Mumbai main' })}
        <div className={styles.field}>
          <label htmlFor="trunk-tenant">Reserved for a tenant (optional)</label>
          {trunk
            ? <p className={styles.fixed}>{trunk.tenant_id ? trunk.tenant_name ?? trunk.tenant_id : 'Shared by all tenants'}</p>
            : <TenantPicker tenants={tenants} value={form.tenant_id} onChange={(id) => set('tenant_id', id)} loading={tenantsLoading} id="trunk-tenant" />}
          <p className={styles.help}>
            {trunk ? 'This cannot be changed.' : 'Only this tenant can use the trunk’s numbers. Leave empty to share it. This cannot be changed later.'}
          </p>
        </div>
        <div className={styles.pair}>
          {text('host', 'Server', { required: true, placeholder: 'sip.example.com' })}
          {number('port', 'Port', 1, 65535)}
        </div>
        <div className={styles.field}>
          <label htmlFor="trunk-mode">How the trunk knows us</label>
          <select id="trunk-mode" value={form.mode} onChange={(e) => set('mode', e.target.value as FormState['mode'])}>
            <option value="digest">Username and password</option>
            <option value="ip">By our address (no password)</option>
          </select>
        </div>
        {digest && (
          <>
            {text('username', 'Username', { required: true })}
            <div className={styles.field}>
              <label htmlFor="trunk-password">Password</label>
              <input
                id="trunk-password"
                type="password"
                autoComplete="new-password"
                value={form.password}
                onChange={(e) => set('password', e.target.value)}
                required={!keepsPassword}
              />
              <p className={styles.help} data-testid="password-hint">
                {keepsPassword
                  ? 'Leave empty to keep the saved password.'
                  : trunk?.password_set
                    ? 'The server, port, transport, username or realm has changed, so enter the password again.'
                    : 'It cannot be viewed after it is saved.'}
              </p>
              {!storeAvailable && <p className={styles.help}>This server has no credential key, so a password cannot be saved.</p>}
            </div>
            <label className={styles.checkbox}>
              <input type="checkbox" checked={form.register} onChange={(e) => set('register', e.target.checked)} />
              Register with the trunk
            </label>
            <p className={styles.help}>Tick this if the provider asks you to register. We then also see a wrong password here, before any call.</p>
          </>
        )}
        <div className={styles.pair}>
          {number('max_channels', 'Calls at once', 1, 10_000, 1, 'As many as the provider sold you. For predictive campaigns you need the agents times the most calls per agent.')}
          {number('cps', 'New calls a second', 0.01, 1000, 'any', 'As the provider allows. At 1, twenty free agents take 20 seconds to get a call each.')}
        </div>
        {text('prefixes', 'Numbers it may call', { placeholder: '+91' }, 'Leading digits with +, separated by commas. Empty allows every number.')}
        <label className={styles.checkbox}>
          <input type="checkbox" checked={form.enabled} onChange={(e) => set('enabled', e.target.checked)} />
          On
        </label>

        <AdvancedSection label="Advanced settings" summary="Transport, number format, caller ID and checks">
          <div className={styles.form}>
            <div className={styles.field}>
              <label htmlFor="trunk-transport">Transport</label>
              <select id="trunk-transport" value={form.transport} onChange={(e) => set('transport', e.target.value as FormState['transport'])}>
                <option value="udp">UDP</option>
                <option value="tcp">TCP</option>
              </select>
            </div>
            <div className={styles.field}>
              <label htmlFor="trunk-format">Number format</label>
              <select id="trunk-format" value={form.number_format} onChange={(e) => set('number_format', e.target.value as FormState['number_format'])}>
                <option value="e164_plus">+919812345678</option>
                <option value="e164_digits">919812345678</option>
                <option value="national_0">09812345678</option>
                <option value="national">9812345678</option>
              </select>
              <p className={styles.help}>Ask the provider which one they want. With the wrong one, every number looks as if it does not exist.</p>
            </div>
            {text('country_code', 'Country code', { required: true, inputMode: 'numeric' })}
            <div className={styles.field}>
              <label htmlFor="trunk-caller-id">Caller ID goes in</label>
              <select id="trunk-caller-id" value={form.caller_id_header} onChange={(e) => set('caller_id_header', e.target.value as FormState['caller_id_header'])}>
                <option value="from">From</option>
                <option value="p_asserted_identity">P-Asserted-Identity</option>
                <option value="p_preferred_identity">P-Preferred-Identity</option>
              </select>
              <p className={styles.help}>{AS_TOLD}</p>
            </div>
            {digest && text('realm', 'Realm (optional)', {}, AS_TOLD)}
            {digest && form.register && number('expires_s', 'Register again after (seconds)', 60, 86_400)}
            {digest && form.register && text('contact_user', 'Contact user (optional)', {}, AS_TOLD)}
            <label className={styles.checkbox}>
              <input type="checkbox" checked={form.probe} onChange={(e) => set('probe', e.target.checked)} />
              Check regularly that the trunk answers
            </label>
            {number('interval_s', 'Check every (seconds)', 10, 300)}
          </div>
        </AdvancedSection>

        {problems.length > 0 && (
          <div ref={problemsRef} tabIndex={-1} className={styles.error} role="alert">
            {problems.map((p) => <p key={p}><ErrorText message={p} /></p>)}
          </div>
        )}
      </form>
    </Modal>
  );
}
