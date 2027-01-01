import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Briefcase, Building2, Check, ChevronDown, LogOut, Moon, Sun } from 'lucide-react';
import { personLabel, personSignIn } from '@magick-agency/domain/sign-in-number';
import { useAuth } from '../../contexts/AuthContext';
import { useTenant } from '../../contexts/TenantContext';
import { useOptionalTheme } from '../../contexts/ThemeContext';
import { STATION_COPY } from '../../utils/agency/stationCopy';
import { shouldCloseSwitcherOnBlur } from '../../utils/switcherFocus';
import styles from './AgentAccountMenu.module.css';

/**
 * The agent's own menu on the screens outside the console shell (the work picker at `/dialer`,
 * the `/dialer/*` pages and the soft phone): who is signed in, which organisation and account
 * they are working in, a way to switch to another account (or organisation) they belong to, the
 * light or dark screen, and Sign out.
 *
 * ── Why these screens need their own ───────────────────────────────────────
 * The console's `ProfileMenu` and its switchers live in `ConsoleLayout`'s top bar and sidebar.
 * A dedicated agent never sees that layout (`AgentLanding` sends them back to `/dialer`), so
 * before this an agent could neither sign out nor leave the account the console happened to pick.
 * The second hurt more than it looks: an agent's account comes from their own memberships (they
 * are below `account.read`, so `GET /accounts` refuses them), and a campaign in any other account
 * refuses their station with a 404. With two accounts and no switcher, the agent was stuck in
 * whichever one came first.
 *
 * ── Not on the station ─────────────────────────────────────────────────────
 * The station has no way out but Finish work (`agencyStationExit.ts`: leaving drops the socket
 * while the API still counts the agent as dialable). Finish work lands on the work picker, which
 * carries this menu, so sign-out and switching are one step away and never under a live call.
 *
 * ── Locked while leaving would cut a customer off ──────────────────────────
 * `lockedReason` (the soft phone's live or unsaved call) keeps the menu readable but disables
 * switching and Sign out, with the reason shown, as `AgentNav` does for its links. Both actions
 * load a new page, which would drop the call. The light or dark screen stays on offer: it changes
 * colours on this page and nothing else.
 *
 * ── Light or dark ──────────────────────────────────────────────────────────
 * Worded and drawn as the station's ⋮ More has it, so an agent meets one name for it. Choosing it
 * leaves the panel open, as `ProfileMenu` does, so a second press puts it back.
 *
 * A disclosure, not an ARIA menu, for the reason `ProfileMenu` gives: the panel holds text and a
 * few buttons reached with Tab. Escape closes it and puts focus back on the trigger; a click
 * outside or Tab past the last control closes it.
 *
 * Renders nothing outside the auth and tenant providers (a page test that mounts neither), the
 * way `AgentNav` reads the role. Without a `ThemeProvider` only the screen choice is left out.
 */

export const AGENT_ACCOUNT_COPY = {
  triggerFallback: 'Your account',
  organisation: 'Organisation',
  account: 'Account',
  noAccount: 'No account',
  switchHint: 'Choose another to switch. Your work list opens again.',
  current: '(open now)',
  signOut: 'Sign out',
  signingOut: 'Signing out…',
  signOutFailed: 'Could not sign out. Check your internet, then try again.',
} as const;

/** `useAuth`, or null outside an `AuthProvider` (some page tests mount none). */
function useAuthOrNull(): ReturnType<typeof useAuth> | null {
  try {
    return useAuth();
  } catch {
    return null;
  }
}

/** `useTenant`, or null outside a `TenantProvider`. */
function useTenantOrNull(): ReturnType<typeof useTenant> | null {
  try {
    return useTenant();
  } catch {
    return null;
  }
}

/** Where an account switch opens: the agent's work picker, under the new account's scope. */
export const AGENT_SWITCH_PATH = '/dialer';

export function AgentAccountMenu({ lockedReason = null }: {
  /** Set while switching or signing out would drop a call: both are disabled, this says why. */
  lockedReason?: string | null;
}) {
  const auth = useAuthOrNull();
  const tenant = useTenantOrNull();
  const themeContext = useOptionalTheme();
  const [open, setOpen] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [signOutFailed, setSignOutFailed] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const baseId = useId();
  const panelId = `${baseId}-panel`;
  const lockId = `${baseId}-lock`;

  useEffect(() => {
    if (!open) return undefined;
    function onPointer(event: MouseEvent) {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) setOpen(false);
    }
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        setOpen(false);
        triggerRef.current?.focus();
      }
    }
    document.addEventListener('mousedown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  if (!auth || !tenant) return null;

  const { user, logout } = auth;
  const tenants = auth.tenants ?? [];
  const accounts = tenant.accounts ?? [];
  const { tenantId, accountId, activeTenant, setActiveAccountId, setActiveTenantId } = tenant;
  const locked = !!lockedReason;

  const activeAccount = accounts.find((a) => a.id === accountId) ?? null;
  const tenantName = activeTenant?.name ?? tenants.find((t) => t.id === tenantId)?.name ?? null;
  const triggerLabel = activeAccount?.name ?? AGENT_ACCOUNT_COPY.triggerFallback;
  const canSwitchAccount = accounts.length > 1 && typeof setActiveAccountId === 'function';
  const canSwitchTenant = tenants.length > 1 && typeof setActiveTenantId === 'function';

  function switchAccount(id: string) {
    if (locked || id === accountId) return;
    setOpen(false);
    setActiveAccountId(id, { path: AGENT_SWITCH_PATH });
  }

  function switchTenant(id: string) {
    if (locked || id === tenantId) return;
    setOpen(false);
    setActiveTenantId(id);
  }

  async function signOut() {
    if (locked || signingOut || typeof logout !== 'function') return;
    setSigningOut(true);
    setSignOutFailed(false);
    try {
      // Signed out, `RequireAuth` sends the page to `/agency/login` (`loginPathFor`).
      await logout();
    } catch {
      setSignOutFailed(true);
      setSigningOut(false);
    }
  }

  const describedBy = locked ? lockId : undefined;

  return (
    <div
      className={styles.wrap}
      ref={wrapRef}
      onBlur={(event) => {
        if (open && shouldCloseSwitcherOnBlur(wrapRef.current, event.relatedTarget)) setOpen(false);
      }}
      data-testid="agent-account-menu"
    >
      <button
        ref={triggerRef}
        type="button"
        className={styles.trigger}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => setOpen((was) => !was)}
        data-testid="agent-account-trigger"
      >
        <Briefcase size={18} aria-hidden="true" />
        <span className={styles.triggerText}>{triggerLabel}</span>
        <ChevronDown size={16} aria-hidden="true" className={open ? styles.chevronOpen : styles.chevron} />
      </button>

      {open ? (
        <div className={styles.panel} id={panelId} data-testid="agent-account-panel">
          <div className={styles.who}>
            <span className={styles.whoName}>{personLabel(user)}</span>
            {personSignIn(user) !== personLabel(user) ? (
              <span className={styles.whoEmail}>{personSignIn(user)}</span>
            ) : null}
          </div>

          <Section
            icon={<Building2 size={16} aria-hidden="true" />}
            heading={AGENT_ACCOUNT_COPY.organisation}
            testId="agent-account-tenants"
            items={canSwitchTenant ? tenants.map((t) => ({ id: t.id, name: t.name })) : null}
            staticName={tenantName}
            activeId={tenantId}
            locked={locked}
            describedBy={describedBy}
            onChoose={switchTenant}
          />

          <Section
            icon={<Briefcase size={16} aria-hidden="true" />}
            heading={AGENT_ACCOUNT_COPY.account}
            testId="agent-account-accounts"
            items={canSwitchAccount ? accounts.map((a) => ({ id: a.id, name: a.name })) : null}
            staticName={activeAccount?.name ?? AGENT_ACCOUNT_COPY.noAccount}
            activeId={accountId}
            locked={locked}
            describedBy={describedBy}
            onChoose={switchAccount}
          />

          {(canSwitchAccount || canSwitchTenant) && !locked ? (
            <p className={styles.hint}>{AGENT_ACCOUNT_COPY.switchHint}</p>
          ) : null}

          {locked ? (
            <p className={styles.lock} id={lockId} data-testid="agent-account-locked">
              {lockedReason}
            </p>
          ) : null}

          <hr className={styles.rule} />

          {themeContext ? (
            <>
              <button
                type="button"
                className={styles.theme}
                onClick={themeContext.toggleTheme}
                data-testid="agent-account-theme"
              >
                {themeContext.theme === 'dark'
                  ? <Sun size={18} aria-hidden="true" />
                  : <Moon size={18} aria-hidden="true" />}
                {themeContext.theme === 'dark' ? STATION_COPY.menuLightScreen : STATION_COPY.menuDarkScreen}
              </button>
              <hr className={styles.rule} />
            </>
          ) : null}

          <button
            type="button"
            className={styles.signOut}
            onClick={() => void signOut()}
            disabled={locked || signingOut}
            aria-describedby={describedBy}
            data-testid="agent-sign-out"
          >
            <LogOut size={18} aria-hidden="true" />
            {signingOut ? AGENT_ACCOUNT_COPY.signingOut : AGENT_ACCOUNT_COPY.signOut}
          </button>
          {signOutFailed ? (
            <p className={styles.error} role="alert" data-testid="agent-sign-out-failed">
              {AGENT_ACCOUNT_COPY.signOutFailed}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/**
 * One scope in the panel: a plain line with nothing to choose (one organisation, one account), or
 * a list of buttons whose open entry is marked and cannot be pressed.
 */
function Section({
  icon,
  heading,
  testId,
  items,
  staticName,
  activeId,
  locked,
  describedBy,
  onChoose,
}: {
  icon: ReactNode;
  heading: string;
  testId: string;
  items: Array<{ id: string; name: string }> | null;
  staticName: string | null;
  activeId: string | null;
  locked: boolean;
  describedBy: string | undefined;
  onChoose: (id: string) => void;
}) {
  const headingId = useId();
  if (!items && !staticName) return null;
  return (
    <div className={styles.section} data-testid={testId}>
      <span className={styles.sectionHeading} id={headingId}>
        {icon}
        {heading}
      </span>
      {items ? (
        <ul className={styles.list} aria-labelledby={headingId}>
          {items.map((item) => {
            const current = item.id === activeId;
            return (
              <li key={item.id}>
                <button
                  type="button"
                  className={styles.option}
                  data-current={current ? 'true' : undefined}
                  aria-current={current ? 'true' : undefined}
                  disabled={current || locked}
                  aria-describedby={describedBy}
                  onClick={() => onChoose(item.id)}
                  data-testid={`${testId}-option`}
                >
                  <span className={styles.optionName}>{item.name}</span>
                  {current ? (
                    <>
                      <Check size={16} aria-hidden="true" />
                      <span className={styles.srOnly}>{` ${AGENT_ACCOUNT_COPY.current}`}</span>
                    </>
                  ) : null}
                </button>
              </li>
            );
          })}
        </ul>
      ) : (
        <span className={styles.staticName} data-testid={`${testId}-current`}>
          {staticName}
        </span>
      )}
    </div>
  );
}

export default AgentAccountMenu;
