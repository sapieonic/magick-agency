import { useEffect, useId, useState } from 'react';
import { ErrorAlert } from '@magick-agency/web-ui/components/ErrorAlert';
import { useToast } from '@magick-agency/web-ui/contexts/ToastContext';
import { FieldError } from '../../components/common/FieldError';
import { PillGroup } from '../../components/campaign-setup';
import { DAY_PILLS, dayPillValues, daysFromPills } from '../../utils/campaignSetup/hoursPresets';
import { putCallingWindow } from '../../api/callSettings';
import type { AgencyAccountCallingWindow, AgencyCallSettingsResponse } from '../../types/call-settings';
import {
  ACCOUNT_WINDOW_COPY as COPY,
  ANY_TIME,
  ceilingLine,
  clippedLine,
  isAnyTime,
  reachesOutsideCeiling,
  windowFindings,
} from '../../utils/callSettings/accountCallingWindow';
import styles from './CallsSettingsPage.module.css';

const COMMON_TIMEZONES = ['Asia/Kolkata', 'Asia/Dubai', 'Asia/Singapore', 'Europe/London', 'America/New_York', 'UTC'];

/** What "Only between these hours" starts from when the saved window is "Any time": the ceiling. */
function ownHoursFrom(ceiling: { start: string; end: string }): { start: string; end: string } {
  return isAnyTime(ceiling) ? { start: '09:00', end: '18:00' } : { start: ceiling.start, end: ceiling.end === '24:00' ? '23:59' : ceiling.end };
}

interface CallingWindowSectionProps {
  data: AgencyCallSettingsResponse;
  tenantId: string;
  accountId: string;
  onSaved: (next: AgencyCallSettingsResponse) => void;
}

/**
 * Settings › Calls, "Calling hours for calls with no campaign" (docs/security.md SEC13, SEC19c):
 * when the soft phone may place a call filed under no campaign. The organisation's calling ceiling
 * is named above the choice; hours that reach outside it are kept and said to be clipped; hours
 * wholly outside it are refused (here and by the server). `agency.calls.manage`, as the page.
 */
export function CallingWindowSection({ data, tenantId, accountId, onSaved }: CallingWindowSectionProps) {
  const { showToast } = useToast();
  // `useId` answers `:r1:`, which a CSS selector (a label's lookup) cannot hold.
  const idBase = `calls-window-${useId().replace(/[^A-Za-z0-9_-]/g, '')}`;
  const saved = data.settings.calling_window;
  const ceiling = data.calling_ceiling;
  const [window, setWindow] = useState<AgencyAccountCallingWindow>(saved);
  const [anyTime, setAnyTime] = useState(isAnyTime(saved));
  const [saving, setSaving] = useState(false);
  const [serverErrors, setServerErrors] = useState<Record<string, string>>({});
  const [saveError, setSaveError] = useState<string | null>(null);
  const [tried, setTried] = useState(false);

  // What is saved, by value, for this account. Every read and every save on the page (the switch
  // above included) hands down a fresh object, often with the same hours: keyed on the object, the
  // switch's save threw away hours typed here and not yet saved (SEC19c). Only a different saved
  // window, or another account, replaces what is shown.
  const savedKey = [tenantId, accountId, saved.start, saved.end, saved.timezone, saved.days.join(',')].join('\t');
  useEffect(() => {
    setWindow(saved);
    setAnyTime(isAnyTime(saved));
    setServerErrors({});
    setSaveError(null);
    setTried(false);
    // `saved` is read when its value changes, which `savedKey` says; its identity says nothing.
  }, [savedKey]);

  const sent: AgencyAccountCallingWindow = anyTime ? { ...window, ...ANY_TIME } : window;
  const findings = windowFindings(sent, ceiling);
  const shown = { ...(tried ? findings : {}), ...serverErrors };
  const errorId = (field: string) => `${idBase}-${field}`;
  const describedBy = (field: string) => (shown[field] ? errorId(field) : undefined);
  const changed = sent.start !== saved.start || sent.end !== saved.end || sent.timezone !== saved.timezone
    || sent.days.join(',') !== saved.days.join(',');

  const edit = (patch: Partial<AgencyAccountCallingWindow>) => {
    setWindow((current) => ({ ...current, ...patch }));
    setServerErrors({});
    setSaveError(null);
  };

  const save = async () => {
    setTried(true);
    if (Object.keys(findings).length > 0 || saving) return;
    setSaving(true);
    const result = await putCallingWindow(sent, tenantId, accountId);
    setSaving(false);
    if (result.ok) {
      setTried(false);
      onSaved(result.value);
      showToast(COPY.saved, 'success');
      return;
    }
    setServerErrors(result.fieldErrors);
    setSaveError(Object.keys(result.fieldErrors).length > 0 ? null : result.message || COPY.saveFailed);
  };

  return (
    <section className="card" aria-labelledby="calls-window-heading" data-testid="calls-window">
      <h2 className={styles.switchLabel} id="calls-window-heading">{COPY.heading}</h2>
      <p className={styles.help}>{COPY.description}</p>
      <p className={styles.help} data-testid="calls-window-ceiling">{ceilingLine(ceiling)}</p>

      <fieldset className={styles.windowChoice}>
        <legend className={styles.srOnly}>{COPY.heading}</legend>
        <label className={styles.radio}>
          <input
            type="radio"
            name={`${idBase}-hours`}
            checked={anyTime}
            onChange={() => {
              setAnyTime(true);
              edit({});
            }}
            data-testid="calls-window-any"
          />
          {COPY.anyTime}
        </label>
        <label className={styles.radio}>
          <input
            type="radio"
            name={`${idBase}-hours`}
            checked={!anyTime}
            onChange={() => {
              setAnyTime(false);
              edit(isAnyTime(window) ? ownHoursFrom(ceiling) : {});
            }}
            data-testid="calls-window-own"
          />
          {COPY.ownHours}
        </label>
      </fieldset>

      {!anyTime ? (
        <div className={styles.windowRow}>
          <div className="form-group">
            <label htmlFor={`${idBase}-start`}>{COPY.start}</label>
            <input
              id={`${idBase}-start`}
              type="time"
              value={window.start}
              onChange={(event) => edit({ start: event.target.value })}
              aria-describedby={describedBy('start')}
              data-testid="calls-window-start"
            />
            <FieldError id={errorId('start')} message={shown['start'] ?? null} className="error-text" />
          </div>
          <div className="form-group">
            <label htmlFor={`${idBase}-end`}>{COPY.end}</label>
            <input
              id={`${idBase}-end`}
              type="time"
              value={window.end}
              onChange={(event) => edit({ end: event.target.value })}
              aria-describedby={describedBy('end')}
              data-testid="calls-window-end"
            />
            <FieldError id={errorId('end')} message={shown['end'] ?? null} className="error-text" />
          </div>
        </div>
      ) : (
        <FieldError id={errorId('end')} message={shown['end'] ?? null} className="error-text" />
      )}
      {!anyTime && !shown['end'] && reachesOutsideCeiling(sent, ceiling) ? (
        <p className={styles.help} data-testid="calls-window-clipped">{clippedLine(ceiling)}</p>
      ) : null}

      <div className={styles.windowDays}>
        <PillGroup
          multiple
          legend={COPY.days}
          size="sm"
          options={DAY_PILLS}
          value={dayPillValues(window.days)}
          onChange={(values) => edit({ days: daysFromPills(values) })}
          describedBy={describedBy('days')}
          testId="calls-window-days"
        />
        <FieldError id={errorId('days')} message={shown['days'] ?? null} className="error-text" />
      </div>

      <div className="form-group">
        <label htmlFor={`${idBase}-timezone`}>{COPY.timezone}</label>
        <input
          id={`${idBase}-timezone`}
          value={window.timezone}
          list={`${idBase}-zones`}
          onChange={(event) => edit({ timezone: event.target.value })}
          aria-describedby={describedBy('timezone')}
          data-testid="calls-window-timezone"
        />
        <datalist id={`${idBase}-zones`}>
          {COMMON_TIMEZONES.map((zone) => <option key={zone} value={zone} />)}
        </datalist>
        <FieldError id={errorId('timezone')} message={shown['timezone'] ?? null} className="error-text" />
      </div>

      <div className={styles.buttons}>
        <button
          type="button"
          className="btn-primary"
          disabled={saving || !changed}
          onClick={() => void save()}
          data-testid="calls-window-save"
        >
          {saving ? COPY.saving : COPY.save}
        </button>
      </div>
      {saveError ? <ErrorAlert message={saveError} /> : null}
    </section>
  );
}
