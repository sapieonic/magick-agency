import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { BellRing, Coffee, Hand, PhoneOff, Volume2, VolumeX, WifiOff, type LucideIcon } from 'lucide-react';
import type { AgencyFloorAlertKind } from '@magick-agency/contracts/api/agency/floor';
import { useTenant } from '../../contexts/TenantContext';
import { useFloorAlerts } from '../../hooks/useFloorAlerts';
import { useHelpChime } from '../../hooks/useHelpChime';
import { useNavGate } from '../../hooks/useNavGate';
import { HOME_GATE, HOME_PATH, passesGate, pathWithin } from '../../utils/consoleNav';
import {
  FLOOR_ALERT_KINDS_BEYOND_LIVE_FLOOR,
  FLOOR_ALERTS_SHOWN_MAX,
  floorAlertItems,
  type FloorAlertItem,
} from '../../utils/agency/floorAlerts';
import { formatCount } from '../../utils/format/number';
import styles from './SupervisorAlerts.module.css';

const KIND_ICONS: Readonly<Record<AgencyFloorAlertKind, LucideIcon>> = {
  help: Hand,
  break_over: Coffee,
  disconnected: WifiOff,
  dnc_override: PhoneOff,
};

/**
 * Supervisor alerts on every page of the console's shell (agent station AS16): one light read of
 * the account's open alerts (`useFloorAlerts`, every 5 s while the tab is visible), a banner that
 * lists them in plain words ("Ravi needs help", "Ravi’s break is over by 6 min", "Ravi is
 * disconnected for 2 min"), each a link to Live floor, and the help chime once per new alert, which
 * the reader mutes for this browser from the banner (the same setting as Live floor's).
 *
 * Only for a reader Live floor is for (`HOME_GATE`: `agency.supervise`, the `agency` capability and
 * the dialer flag); anyone else never asks, and a 403 or a failing read shows nothing.
 *
 * On Live floor itself the banner shows only the kinds Live floor has no row for (a call placed
 * through the do-not-call list, SEC4): Needs you now has a row for each other kind, each with
 * its action (Need help, an agent disconnected past 20 s, a break over its limit), and the cards
 * say the same. The alerts are still read there, and chimed, into the one set of heard alerts the
 * page's own chime shares (`useHelpChime`): whichever read hears an alert first chimes it, once,
 * so leaving or opening Live floor never chimes one again.
 *
 * Light: it is its own component, so a poll re-renders it alone, never the shell or the page; the
 * rows re-render only when their words change (`AlertRows` is memoised on a signature).
 */
export function SupervisorAlerts() {
  const { tenantId, accountId, role } = useTenant();
  const gate = useNavGate();
  const enabled = Boolean(accountId) && passesGate(HOME_GATE, gate);
  const response = useFloorAlerts(tenantId, accountId, enabled, role);
  const { pathname } = useLocation();
  const onLiveFloor = pathWithin(pathname, HOME_PATH);

  const items = useMemo(
    () => (response ? floorAlertItems(response.alerts, response.as_of) : null),
    [response],
  );
  // One string per state of the banner: a poll that says the same keeps every memo below.
  const signature = items === null ? '' : items.map((item) => `${item.id}\t${item.text}`).join('\n');
  // Keyed on the signature on purpose: a new response with the same words is the same rows.
  const stableItems = useMemo(() => items ?? [], [signature]);
  const ready = items !== null;
  const ids = useMemo(() => (ready ? stableItems.map((item) => item.id) : null), [ready, stableItems]);
  // Heard once on the page, whichever read sees an alert first: Live floor's own chime shares the set.
  const chimeKeys = useMemo(
    () => (ready ? stableItems.map((item) => ({ kind: item.kind, key: item.chimeKey })) : null),
    [ready, stableItems],
  );
  const chime = useHelpChime(chimeKeys);

  // Said once to a screen reader when a new alert comes in (not on the first read, not every poll).
  const announced = useRef<Set<string> | null>(null);
  const [announcement, setAnnouncement] = useState('');
  useEffect(() => {
    if (ids === null) return;
    if (announced.current === null) {
      announced.current = new Set(ids);
      return;
    }
    const fresh = stableItems.filter((item) => !announced.current!.has(item.id));
    for (const item of fresh) announced.current.add(item.id);
    if (fresh.length > 0) setAnnouncement(fresh.map((item) => item.text).join('. '));
  }, [ids, stableItems]);

  // On Live floor, only what it has no row of its own for (SEC4); memoised so a poll keeps the rows.
  const bannerItems = useMemo(
    () => (onLiveFloor ? stableItems.filter((item) => FLOOR_ALERT_KINDS_BEYOND_LIVE_FLOOR.has(item.kind)) : stableItems),
    [onLiveFloor, stableItems],
  );

  if (!enabled) return null;
  if (onLiveFloor && bannerItems.length === 0) return null;
  return (
    <>
      {onLiveFloor ? null : <p className="sr-only" aria-live="polite" data-testid="supervisor-alerts-announcement">{announcement}</p>}
      {bannerItems.length > 0 ? (
        <section className={styles.banner} aria-label="Alerts" data-testid="supervisor-alerts">
          <BellRing size={16} aria-hidden="true" className={styles.bell} />
          <AlertRows items={bannerItems} />
          <button
            type="button"
            className={styles.sound}
            onClick={chime.toggle}
            aria-pressed={chime.on}
            aria-label="Alert sound"
            title={chime.on ? 'Sound is on. Press to turn it off in this browser.' : 'Sound is off. Press to turn it on in this browser.'}
            data-testid="supervisor-alerts-sound"
          >
            {chime.on ? <Volume2 size={16} aria-hidden="true" /> : <VolumeX size={16} aria-hidden="true" />}
          </button>
        </section>
      ) : null}
    </>
  );
}

/**
 * The rows, each a link: to the call for a DNC override (SEC4), to Live floor for the rest. Past
 * {@link FLOOR_ALERTS_SHOWN_MAX} the rest are counted on a button that opens them all here, on
 * whatever page the banner is (SEC4a): a link to Live floor would lead nowhere new for the kinds Live
 * floor has no row of its own for, and on Live floor it is the page already shown.
 */
const AlertRows = memo(function AlertRows({ items }: { items: readonly FloorAlertItem[] }) {
  const [open, setOpen] = useState(false);
  const hidden = Math.max(0, items.length - FLOOR_ALERTS_SHOWN_MAX);
  // Closed again once nothing is hidden, so the next time the rows overflow they start counted.
  if (open && hidden === 0) setOpen(false);
  const shown = open ? items : items.slice(0, FLOOR_ALERTS_SHOWN_MAX);
  return (
    <ul className={styles.rows}>
      {shown.map((item) => {
        const Icon = KIND_ICONS[item.kind];
        return (
          <li key={item.id} className={styles.row} data-kind={item.kind}>
            <Link to={item.href ?? HOME_PATH} className={styles.link} data-testid={`supervisor-alert-${item.kind}`}>
              <Icon size={14} aria-hidden="true" />
              {item.text}
            </Link>
          </li>
        );
      })}
      {hidden > 0 ? (
        <li className={styles.row}>
          <button
            type="button"
            className={styles.more}
            onClick={() => setOpen((was) => !was)}
            aria-expanded={open}
            data-testid="supervisor-alerts-more"
          >
            {open ? 'Show fewer' : `Show ${formatCount(hidden)} more`}
          </button>
        </li>
      ) : null}
    </ul>
  );
});
