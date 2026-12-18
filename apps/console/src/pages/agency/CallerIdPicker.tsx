import { useEffect, useMemo, useRef, type ReactElement, type ReactNode } from 'react';
import { telephonyProviderAlias } from '@magick-agency/web-ui/telephonyProviders';
import { formatSearchNumber } from '@magick-agency/domain/customer-search-number';
import { ChoiceCardGroup, type ChoiceCardOption } from '../../components/campaign-setup';
import { usePhoneNumbers } from '../../hooks/usePhoneNumbers';
import { carrierKey, carrierName, numberOnCarrier, type CarrierChoice } from '../../utils/agencyCarriers';
import type { CallerIdStandingReason } from '@magick-agency/contracts/api/agency/phone-numbers';
import type { TenantPhoneAssignment } from '../../types/phone-number';
import styles from './CallerIdPicker.module.css';

export interface CallerIdPickerProps {
  selected: string[];
  onChange: (next: string[]) => void;
  /**
   * The carrier account the campaign dials on. Only its numbers are offered: same carrier
   * AND same credential (null for the service's own account).
   */
  carrier: CarrierChoice;
  /** The carrier account's label, for a tenant's own account (`AgencyCarrier.label`). */
  carrierLabel?: string | null;
  /**
   * False when the carriers list no longer offers this carrier account (disabled, invalid
   * or revoked: `carrierActive`). Its numbers drop out of the list then, and the empty
   * state names the account as the cause rather than a missing number.
   */
  carrierActive?: boolean;
  disabled?: boolean;
  /**
   * `list` (default): the compact tick-box list campaign Settings has always shown. `cards`: the
   * campaign setup's large cards (CS1, step 1), each number spaced for reading with its label
   * under it, through `ChoiceCardGroup`. Both keep every rule below; only the look differs.
   */
  layout?: 'list' | 'cards';
  /** The cards' group name (a visible legend). Cards only. */
  legend?: ReactNode;
  /**
   * The stored caller IDs the campaign may not dial, and why (`GET …/caller-id-standing`, AN6,
   * AN7). Each is shown apart with its reason and a Remove button, never as a number to pick.
   */
  standing?: ReadonlyMap<string, CallerIdStandingReason>;
}

/** Why a stored number is skipped, in words (AN6, AN7). */
export const CALLER_ID_STANDING_WORDS: Record<CallerIdStandingReason, string> = {
  other_accounts: 'No longer allowed for this account. It’s skipped when dialling.',
  not_in_inventory: 'Not one of your organisation’s numbers on this carrier account. It’s skipped when dialling.',
  retired: 'This number has been retired. It’s skipped when dialling.',
  own_carrier_account: 'This number is on your own carrier account, not the one this campaign dials on. It’s skipped when dialling.',
};

/**
 * Whether a number is the account's default: the account's own default (AN8) when the server
 * sends it, else the organisation's (an older server).
 */
export function isDefaultNumber(pn: Pick<TenantPhoneAssignment, 'account_default' | 'is_default'>): boolean {
  return pn.account_default ?? pn.is_default;
}

/**
 * Which numbers a campaign dials FROM.
 *
 * Required, not optional. The API rejects a campaign with an empty `caller_ids`
 * (`agency-campaigns.routes.ts`), and the pacing engine throws outright when it
 * has no pool to rotate — so a campaign without one cannot be created and could
 * not dial if it were.
 *
 * Filtered to the campaign's carrier account because a caller ID is dialled on the
 * account it belongs to: the server refuses a tenant-account campaign whose caller IDs
 * are not that account's numbers, and a service-account campaign any number pinned to a
 * tenant's own account, even on the same carrier (docs/carriers.md CR9).
 *
 * When the carrier changes (the page's carrier choice), selected numbers that are not on
 * the new carrier account are dropped, once the account's numbers are known: they would
 * be hidden here and still sent.
 *
 * A selected number the account no longer lists on THIS carrier account (a sync or a
 * platform administrator retired it, or it was untagged from the account) is not pruned on
 * load: it is shown as its own row, marked no longer available, with a Remove button, so
 * the count matches what is on screen and the supervisor can take it out. The server keeps
 * such a number when a save leaves it in the pool, and the dialler skips it (PL13).
 */
export function CallerIdPicker({
  selected,
  onChange,
  carrier,
  carrierLabel = null,
  carrierActive = true,
  disabled = false,
  layout = 'list',
  legend = 'Numbers to call from',
  standing,
}: CallerIdPickerProps) {
  const { phoneNumbers, loading, error } = usePhoneNumbers();
  const key = carrierKey(carrier);
  const name = carrierName({ ...carrier, label: carrierLabel });

  // Keyed on the two fields, not the object: a new object naming the same account must
  // not refilter (and so must not re-run the pruning effect below).
  const { telephony_provider: provider, telephony_credential_id: credentialId } = carrier;
  const { onCarrier, otherCount, isOnCarrier } = useMemo(() => {
    const all = phoneNumbers ?? [];
    const fit = all.filter((pn) =>
      numberOnCarrier(pn, { telephony_provider: provider, telephony_credential_id: credentialId }));
    const phones = new Set(fit.map((pn) => pn.phone_number));
    return { onCarrier: fit, otherCount: all.length - fit.length, isOnCarrier: (phone: string) => phones.has(phone) };
  }, [phoneNumbers, provider, credentialId]);
  // A number the campaign may not dial is never offered as one to pick, even if the list has it.
  const offered = useMemo(
    () => (standing && standing.size > 0 ? onCarrier.filter((pn) => !standing.has(pn.phone_number)) : onCarrier),
    [onCarrier, standing],
  );
  const isOffered = (phone: string) => isOnCarrier(phone) && !standing?.has(phone);

  // The carrier the selection was last checked against. Seeded with the first one, so a
  // campaign's stored pool is never pruned on load, only on a change of carrier.
  const checkedKey = useRef(key);
  useEffect(() => {
    if (checkedKey.current === key || loading || error) return;
    checkedKey.current = key;
    const kept = selected.filter(isOnCarrier);
    if (kept.length !== selected.length) onChange(kept);
  }, [key, loading, error, isOnCarrier, selected, onChange]);

  // Selected numbers not offered on this carrier account any more. Only meaningful once
  // the numbers are known (the loading and error branches return first).
  const unavailable = selected.filter((phone) => !isOffered(phone));
  /** Those with no reason from the standing read: said together under the list. */
  const unexplained = unavailable.filter((phone) => !standing?.has(phone));

  const toggle = (phone: string) => {
    onChange(
      selected.includes(phone) ? selected.filter((p) => p !== phone) : [...selected, phone],
    );
  };

  const withUnavailable = (body: ReactElement) => (
    unavailable.length === 0 ? body : (
      <>
        {body}
        <ul className={styles.list} aria-label="Selected numbers no longer available">
          {unavailable.map((phone) => (
            <li key={phone} className={styles.row} data-testid="caller-id-unavailable">
              <span className={styles.number}>{phone}</span>
              {standing?.has(phone)
                ? <span className={styles.unavailable} data-testid="caller-id-standing">{CALLER_ID_STANDING_WORDS[standing.get(phone)!]}</span>
                : <span className={styles.unavailable}>No longer available</span>}
              <button
                type="button"
                className={styles.remove}
                disabled={disabled}
                onClick={() => toggle(phone)}
                aria-label={`Remove ${phone}`}
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
        {unexplained.length > 0 && (
          <p className={styles.hint}>
            {unexplained.length === 1 ? 'This number is' : 'These numbers are'} no longer available
            to this account on {name}, so calls skip {unexplained.length === 1 ? 'it' : 'them'}.
            Remove {unexplained.length === 1 ? 'it' : 'them'} to tidy the list.
          </p>
        )}
      </>
    )
  );

  // The cards' legend names the field; with no cards to show (loading, an error, no numbers)
  // it is said above the state instead, so the field keeps its name.
  const titled = (body: ReactElement) => (
    layout === 'cards' ? (
      <div className={styles.picker}>
        <p className={styles.cardsLegend}>{legend}</p>
        {body}
      </div>
    ) : body
  );

  if (loading) return titled(<p className={styles.status}>Loading your numbers…</p>);
  if (error) return titled(<p className={styles.error}>{error}</p>);

  if (offered.length === 0 && !carrierActive) {
    // PL4: an account that is not active offers no numbers, so the fix is the account.
    return titled(withUnavailable(
      <div className={styles.empty}>
        <p className={styles.emptyTitle}>
          {carrierLabel
            ? `This campaign’s carrier account, ${name}, is not active.`
            // No longer listed, so its label is not known here: never "your own account".
            : `This campaign’s ${telephonyProviderAlias(provider)} carrier account is not active.`}
        </p>
        <p className={styles.emptyBody}>
          It has been disabled, or the carrier no longer accepts its credentials, so its numbers
          cannot be used and the campaign cannot dial on it. Contact support to have it
          re-enabled, or choose another carrier.
        </p>
      </div>,
    ));
  }

  if (offered.length === 0) {
    return titled(withUnavailable(
      <div className={styles.empty}>
        <p className={styles.emptyTitle}>No numbers on {name} are assigned to this account.</p>
        <p className={styles.emptyBody}>
          This campaign dials through {name}, so at least one of its numbers has to be assigned
          before the campaign can dial.
          {otherCount > 0 && (
            <>
              {' '}
              This account has {otherCount} number{otherCount === 1 ? '' : 's'} on other carrier accounts —
              those cannot be used with {name}.
            </>
          )}{' '}
          Contact support to have one assigned.
        </p>
      </div>,
    ));
  }

  /*
    Named rather than silently filtered. An operator who has just assigned a
    number on another carrier and cannot find it here would otherwise have
    no way to tell an absent number from a broken picker.
  */
  const excluded = otherCount > 0 ? (
    <p className={styles.excluded}>
      {`${otherCount} number${otherCount === 1 ? '' : 's'} on other carrier accounts ${otherCount === 1 ? 'is' : 'are'} not shown — this campaign dials through ${name} only.`}
    </p>
  ) : null;

  if (layout === 'cards') {
    const options: ChoiceCardOption[] = offered.map((pn) => ({
      value: pn.phone_number,
      title: formatSearchNumber(pn.phone_number),
      description: pn.label ?? undefined,
      aside: isDefaultNumber(pn) ? 'Default' : undefined,
    }));
    // The cards hold only this carrier's numbers. A selection change is one number in or out;
    // applying it through `toggle` keeps the pool's order and any no-longer-available number
    // (listed under the cards) that the group cannot see.
    const shownSelected = selected.filter(isOffered);
    return withUnavailable(
      <div className={styles.picker}>
        <ChoiceCardGroup
          multiple
          legend={legend}
          columns={2}
          size="lg"
          options={options}
          value={shownSelected}
          disabled={disabled}
          testId="caller-id-cards"
          onChange={(next) => {
            const changed =
              next.find((phone) => !shownSelected.includes(phone)) ??
              shownSelected.find((phone) => !next.includes(phone));
            if (changed !== undefined) toggle(changed);
          }}
        />
        <p className={styles.hint}>
          {selected.length === 0
            ? 'Pick at least one number. Pick more than one to rotate numbers. Most campaigns need one.'
            : 'Pick more than one to rotate numbers. Most campaigns need one.'}
        </p>
        {excluded}
      </div>,
    );
  }

  return withUnavailable(
    <div className={styles.picker}>
      <ul className={styles.list}>
        {offered.map((pn) => {
          const checked = selected.includes(pn.phone_number);
          return (
            <li key={pn.phone_number_id ?? pn.phone_number}>
              <label className={styles.row}>
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={disabled}
                  onChange={() => toggle(pn.phone_number)}
                />
                <span className={styles.number}>{pn.phone_number}</span>
                {pn.label && <span className={styles.label}>{pn.label}</span>}
                {isDefaultNumber(pn) && <span className={styles.default}>Default</span>}
              </label>
            </li>
          );
        })}
      </ul>

      <p className={styles.hint}>
        {selected.length === 0
          ? 'Pick at least one number. Calls will show it as the caller ID.'
          : `${selected.length} selected. Calls rotate through them evenly.`}
      </p>

      {excluded}
    </div>,
  );
}
