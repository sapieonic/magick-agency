import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { Modal } from '@magick-agency/web-ui/components/Modal';
import { LoadingSpinner } from '@magick-agency/web-ui/components/LoadingSpinner';
import { formatPhone } from '@magick-agency/web-ui/format';
import type {
  NumberAccountsErrorCode,
  NumberAccountsImpactResponse,
  NumberCampaignUse,
  NumberInboundAction,
  OrganisationPhoneNumber,
} from '@magick-agency/contracts/api/agency/phone-numbers';
import { getNumberAccountsImpact, updateNumberAccounts } from '../../../api/phone-numbers';
import { useTenant } from '../../../contexts/TenantContext';
import { useUrlScope } from '../../../contexts/UrlScopeContext';
import { errorCode, errorStatus } from '../../../utils/agencyErrors';
import { joinAnd } from '../../../utils/agencyCampaignConfigForm';
import {
  NUMBER_ACCOUNTS_FORBIDDEN,
  NUMBER_ACCOUNTS_REFUSAL_WORDS,
  bodyFrom,
  campaignLossSentence,
  campaignsByAccount,
  defaultsLost,
  draftChanged,
  draftFrom,
  tickedIds,
  type NumberAccountsDraft,
} from './numberAccounts';
import styles from './PhoneNumbersSettings.module.css';

/**
 * Who may call from one of the organisation's numbers (docs/decisions.md AN3–AN11): "All accounts,
 * now and future" or "Only these accounts", with a Default per ticked account. Before Save it
 * asks the server what the choice takes away (AN10) and says so: the campaigns that will stop
 * dialling from the number, with links to their Settings, and the inbound route that answers it,
 * whose fate the admin must choose (AN11). Mirrors Team's Account access panel.
 */
export interface NumberAccountsModalProps {
  number: OrganisationPhoneNumber;
  /** The organisation's accounts, to tick. */
  accounts: ReadonlyArray<{ id: string; name: string }>;
  /** Each account's default number now (`accountDefaults`), to say what a new default replaces. */
  currentDefaults: ReadonlyMap<string, { assignmentId: string; phoneNumber: string }>;
  onClose: () => void;
  onSaved: (updated: OrganisationPhoneNumber) => void;
}

type ImpactState =
  | { status: 'none' }
  | { status: 'checking' }
  | { status: 'failed' }
  | { status: 'ready'; impact: NumberAccountsImpactResponse };

function refusalWords(err: unknown): string {
  const code = errorCode(err);
  if (code && code in NUMBER_ACCOUNTS_REFUSAL_WORDS) return NUMBER_ACCOUNTS_REFUSAL_WORDS[code as NumberAccountsErrorCode];
  if (errorStatus(err) === 403) return NUMBER_ACCOUNTS_FORBIDDEN;
  return err instanceof Error && err.message ? err.message : 'Could not save. Try again.';
}

/** A campaign's Settings, at its caller IDs; a campaign in another account opens under that account. */
function CampaignLink({ campaign }: { campaign: NumberCampaignUse }) {
  const { tenantId, accountId } = useTenant();
  const { go } = useUrlScope();
  const path = `/agency/campaigns/${encodeURIComponent(campaign.campaign_id)}/settings#caller-ids`;
  if (campaign.account_id === accountId || !tenantId) {
    return <Link to={path} className={styles.campaignLink}>{campaign.campaign_name}</Link>;
  }
  return (
    <button
      type="button"
      className={styles.campaignLinkButton}
      onClick={() => go({ tenantId, accountId: campaign.account_id }, path)}
      title={`Opens ${campaign.account_name}`}
    >
      {campaign.campaign_name}
    </button>
  );
}

/** An inbound route's editor; a route in another account opens under that account, as {@link CampaignLink}. */
function InboundRouteLink({ route }: { route: { route_id: string; route_name: string; account_id: string; account_name: string } }) {
  const { tenantId, accountId } = useTenant();
  const { go } = useUrlScope();
  const path = `/settings/inbound/${encodeURIComponent(route.route_id)}`;
  if (route.account_id === accountId || !tenantId) {
    return <Link to={path} className={styles.campaignLink} data-testid="number-impact-route-link">{route.route_name}</Link>;
  }
  return (
    <button
      type="button"
      className={styles.campaignLinkButton}
      onClick={() => go({ tenantId, accountId: route.account_id }, path)}
      title={`Opens ${route.account_name}`}
      data-testid="number-impact-route-link"
    >
      {route.route_name}
    </button>
  );
}

export function NumberAccountsModal({ number, accounts, currentDefaults, onClose, onSaved }: NumberAccountsModalProps) {
  const { tenantId } = useTenant();
  const [draft, setDraft] = useState<NumberAccountsDraft>(() => draftFrom(number));
  const [impact, setImpact] = useState<ImpactState>({ status: 'none' });
  const [impactTry, setImpactTry] = useState(0);
  const [inbound, setInbound] = useState<NumberInboundAction | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const shown = formatPhone(number.phone_number);

  /** Every account of the organisation, and any the number names that the list lacks, so none is dropped unseen. */
  const offered = useMemo(() => {
    const listed = accounts.map((a) => ({ id: a.id, name: a.name }));
    const known = new Set(listed.map((a) => a.id));
    for (const a of number.accounts) {
      if (!known.has(a.account_id)) listed.push({ id: a.account_id, name: a.account_name });
    }
    return listed;
  }, [accounts, number.accounts]);

  const changed = draftChanged(number, draft);
  const ticked = tickedIds(draft);
  const nothingTicked = draft.scope === 'accounts' && ticked.length === 0;
  const tickedKey = draft.scope === 'all' ? 'all' : ticked.join(',');

  /*
    What the choice takes away, asked again whenever the set of accounts changes (a default alone
    takes nothing away). "All accounts" takes nothing away, so it is not asked.
  */
  useEffect(() => {
    setInbound(null);
    // Read through its key, so a new array naming the same accounts does not ask again.
    const ids = tickedKey === 'all' || tickedKey === '' ? [] : tickedKey.split(',');
    if (!tenantId || !changed || ids.length === 0) {
      setImpact({ status: 'none' });
      return undefined;
    }
    let live = true;
    setImpact({ status: 'checking' });
    getNumberAccountsImpact(tenantId, number.assignment_id, ids)
      .then((res) => { if (live) setImpact({ status: 'ready', impact: res }); })
      .catch(() => { if (live) setImpact({ status: 'failed' }); });
    return () => { live = false; };
  }, [tenantId, number.assignment_id, tickedKey, changed, impactTry]);

  const route = impact.status === 'ready' ? impact.impact.inbound_route : null;
  const moveTargets = impact.status === 'ready' ? impact.impact.move_targets : [];
  const lostCampaigns = impact.status === 'ready' ? campaignsByAccount(impact.impact.campaigns) : [];
  const lostDefaults = changed ? defaultsLost(number, draft) : [];
  const replacedDefaults = draft.scope === 'accounts'
    ? ticked.flatMap((id) => {
      if (!draft.ticked[id]) return [];
      const now = currentDefaults.get(id);
      if (!now || now.assignmentId === number.assignment_id) return [];
      const name = offered.find((a) => a.id === id)?.name ?? 'This account';
      return [{ id, name, phone: now.phoneNumber }];
    })
    : [];

  const waitingOnImpact = draft.scope === 'accounts' && changed && impact.status !== 'ready' && !nothingTicked;
  const routeUnanswered = route !== null && inbound === null;
  const canSave = changed && !saving && !nothingTicked && !waitingOnImpact && !routeUnanswered;

  const close = () => {
    if (!saving) onClose();
  };

  const setScope = (scope: 'all' | 'accounts') => {
    setSaveError(null);
    setDraft((d) => ({ ...d, scope }));
  };

  const toggleAccount = (id: string, on: boolean) => {
    setSaveError(null);
    setDraft((d) => {
      const next = { ...d.ticked };
      if (on) next[id] = false;
      else delete next[id];
      return { ...d, ticked: next };
    });
  };

  const toggleDefault = (id: string, on: boolean) => {
    setSaveError(null);
    setDraft((d) => ({ ...d, ticked: { ...d.ticked, [id]: on } }));
  };

  const retryImpact = useCallback(() => setImpactTry((n) => n + 1), []);

  const save = async () => {
    if (!tenantId || !canSave) return;
    setSaving(true);
    setSaveError(null);
    try {
      const res = await updateNumberAccounts(tenantId, number.assignment_id, bodyFrom(draft, route ? inbound : null));
      onSaved(res.phone_number);
    } catch (err) {
      setSaveError(refusalWords(err));
      // The route changed since the check: ask again, so the choice is offered.
      if (errorCode(err) === 'inbound_route_affected' || errorCode(err) === 'move_target_invalid') retryImpact();
    } finally {
      setSaving(false);
    }
  };

  const impactBlock = () => {
    if (draft.scope === 'all' || !changed || nothingTicked) return null;
    if (impact.status === 'checking' || impact.status === 'none') {
      return (
        <div className={styles.note} data-testid="number-impact-checking">
          <LoadingSpinner size="sm" /> Checking what this change affects…
        </div>
      );
    }
    if (impact.status === 'failed') {
      return (
        <div className={styles.warning} role="alert" data-testid="number-impact-failed">
          We couldn’t check what this change affects, so it can’t be saved yet.{' '}
          <button type="button" className={styles.inlineButton} onClick={retryImpact}>Try again</button>
        </div>
      );
    }
    if (lostCampaigns.length === 0 && !route) {
      return (
        <p className={styles.note} data-testid="number-impact-none">
          No campaign or inbound route loses this number.
        </p>
      );
    }
    return (
      <>
        {lostCampaigns.map((group) => (
          <div key={group.accountId} className={styles.warning} role="status" data-testid={`number-impact-campaigns-${group.accountId}`}>
            <p className={styles.warningText}>{campaignLossSentence(group.campaigns.length, group.accountName)}</p>
            <ul className={styles.campaignList}>
              {group.campaigns.map((c) => (
                <li key={c.campaign_id}><CampaignLink campaign={c} /></li>
              ))}
            </ul>
          </div>
        ))}
        {route && (
          <fieldset className={styles.warning} data-testid="number-impact-route">
            <legend className={styles.warningLegend}>
              Calls to this number are answered by the inbound route <InboundRouteLink route={route} /> in {route.account_name}.{' '}
              {route.account_name} will lose the number. Choose what happens to the route:
            </legend>
            <label className={styles.choice}>
              <input
                type="radio"
                name="number-inbound"
                checked={inbound?.action === 'detach'}
                onChange={() => setInbound({ action: 'detach' })}
                disabled={saving}
              />
              Take it off the route {route.route_name}
            </label>
            {moveTargets.map((t) => (
              <label key={t.route_id} className={styles.choice}>
                <input
                  type="radio"
                  name="number-inbound"
                  checked={inbound?.action === 'move' && inbound.route_id === t.route_id}
                  onChange={() => setInbound({ action: 'move', route_id: t.route_id })}
                  disabled={saving}
                />
                Move it to {t.route_name} ({t.account_name})
              </label>
            ))}
            {moveTargets.length === 0 && (
              <p className={styles.noteSmall}>No route in an account that keeps this number can take it.</p>
            )}
            {inbound?.action === 'detach' && (
              <p className={styles.noteSmall}>Callers to this number will hear the closed message until a route answers it.</p>
            )}
          </fieldset>
        )}
      </>
    );
  };

  return (
    <Modal
      open
      size="md"
      onClose={close}
      title={`Who can use ${shown}`}
      subtitle="Choose which accounts may call from this number."
    >
      <fieldset className={styles.scopeChoices}>
        <legend className="sr-only">Which accounts</legend>
        <label className={styles.choice}>
          <input
            type="radio"
            name="number-scope"
            checked={draft.scope === 'all'}
            onChange={() => setScope('all')}
            disabled={saving}
          />
          All accounts, now and future
        </label>
        <label className={styles.choice}>
          <input
            type="radio"
            name="number-scope"
            checked={draft.scope === 'accounts'}
            onChange={() => setScope('accounts')}
            disabled={saving}
          />
          Only these accounts
        </label>
      </fieldset>

      {draft.scope === 'all' ? (
        <p className={styles.note}>Every account can call from this number, including accounts added later.</p>
      ) : offered.length === 0 ? (
        <p className={styles.note}>There are no accounts to choose from.</p>
      ) : (
        <>
          <p className={styles.note}>Other accounts won’t see this number anywhere: not in campaigns, the soft phone or inbound routes.</p>
          <div className={styles.seatList} role="group" aria-label="Accounts">
            {offered.map((account) => {
              const on = account.id in draft.ticked;
              const checkId = `number-${number.assignment_id}-${account.id}`;
              return (
                <div key={account.id} className={styles.seatRow} data-testid={`number-account-row-${account.id}`}>
                  <input
                    id={checkId}
                    type="checkbox"
                    checked={on}
                    disabled={saving}
                    onChange={(e) => toggleAccount(account.id, e.target.checked)}
                  />
                  <label htmlFor={checkId} className={`${styles.seatName} ${on ? '' : styles.seatNameOff}`}>
                    {account.name}
                  </label>
                  {on ? (
                    <label className={styles.defaultToggle}>
                      <input
                        type="checkbox"
                        checked={draft.ticked[account.id] === true}
                        disabled={saving}
                        onChange={(e) => toggleDefault(account.id, e.target.checked)}
                        aria-label={`Default for ${account.name}`}
                      />
                      Default
                    </label>
                  ) : <span />}
                </div>
              );
            })}
          </div>
          <p className={styles.noteSmall}>
            The default is the number New campaign fills in for that account. Each account has one default.
          </p>
        </>
      )}

      {replacedDefaults.map((r) => (
        <p key={r.id} className={styles.warning} role="status" data-testid={`number-default-replaces-${r.id}`}>
          {r.name}’s default is {formatPhone(r.phone)} now. Saving makes this number its default instead.
        </p>
      ))}
      {lostDefaults.length > 0 && (
        <p className={styles.warning} role="status" data-testid="number-default-lost">
          This number will no longer be the default for {joinAnd(lostDefaults)}. New campaigns there will start
          with no number picked until another default is set.
        </p>
      )}
      {nothingTicked && (
        <p className={styles.warning} role="status" data-testid="number-nothing-ticked">
          {NUMBER_ACCOUNTS_REFUSAL_WORDS.no_accounts}
        </p>
      )}

      {impactBlock()}

      {saveError && <p className="error-text" role="alert" data-testid="number-save-error">{saveError}</p>}

      <div className={styles.modalFooter}>
        <button type="button" className="btn-secondary" onClick={close} disabled={saving}>Cancel</button>
        <button
          type="button"
          className="btn-primary"
          onClick={() => void save()}
          disabled={!canSave}
          data-testid="number-accounts-save"
        >
          {saving ? 'Saving…' : 'Save'}
        </button>
      </div>
    </Modal>
  );
}
