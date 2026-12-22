import { useState, useCallback, useMemo } from 'react';
import { Search, Users, UserPlus } from 'lucide-react';
import { useTeam } from '../../hooks/useTeam';
import { usePermission } from '../../hooks/usePermission';
import { useTenant } from '../../contexts/TenantContext';
import { canManageRole, hasPermission } from '@magick-agency/contracts/rbac';
import { formatSignInNumber, personSignIn } from '@magick-agency/domain/sign-in-number';
import { personMatches } from '@magick-agency/web-ui/personSearch';
import { removeUserMembership, resumeMember, signOutMemberEverywhere } from '../../api/users';
import { SIGN_OUT_SEATS_OUTSIDE_REACH } from '@magick-agency/contracts/api/platform/auth';
import { errorCode } from '../../utils/agencyErrors';
import { formatRelativeTime } from '@magick-agency/web-ui/format';
import { PageHeader } from '@magick-agency/web-ui/components/PageHeader';
import { LoadingSpinner } from '@magick-agency/web-ui/components/LoadingSpinner';
import { ErrorAlert } from '@magick-agency/web-ui/components/ErrorAlert';
import { EmptyState } from '@magick-agency/web-ui/components/EmptyState';
import { ConfirmDialog } from '@magick-agency/web-ui/components/ConfirmDialog';
import { ErrorText } from '@magick-agency/web-ui/components/ErrorText';
import { PageDescription } from '../../components/common';
import { getRoleLevel } from '../../utils/permissions';
import { isPaused } from '../../utils/pausedMember';
import type { TenantMember } from '../../types/team';
import { getRoleColor, getRoleLabel } from './teamRoles';
import { InviteModal } from './InviteModal';
import { ResendInviteModal } from './ResendInviteModal';
import { MemberAccessModal } from './MemberAccessModal';
import { MemberActionsMenu, errorMessage, memberName } from './MemberActionsMenu';
import { phoneRefusal } from './phoneInvite';
import styles from './TeamPage.module.css';

// The invitation rules live in `teamInvites.ts`; re-exported for the tests (and
// any caller) that import them from the page.
export { inviteNotKnownJoined, inviteSignInUrl, invitationIsResendable, isInvitationLink } from './teamInvites';

/* ── Helpers ──────────────────────────────────── */

/** The search appears once the list is longer than a glance. */
const SEARCH_THRESHOLD = 8;

/**
 * The Invite column's two values, styled the same way
 * `ROLE_COLOR_MAP` styles the Role column beside it — `--warning` for a state
 * that needs attention, `--success` for the settled one. Not `--live`: live
 * is reserved for what the platform is doing right now (a live call, a running
 * broadcast), and somebody who has not signed up for days is a static fact
 * about a row, not motion.
 */
const INVITE_BADGE_COLOR: Record<'active' | 'pending', string> = {
  pending: 'var(--warning)',
  active: 'var(--success)',
};

/**
 * Operator-facing copy. The wire enum (`'active' | 'pending'`) must never reach
 * the screen as-is, and `'active'` must not reach it in TRANSLATION either:
 * `Membership.status` is separately `'active' | 'inactive' | 'revoked'`, and
 * super-admin's own tenant-members table already renders a green **Active** for
 * that different fact (`SATenantDetailPage`'s `saStatusLabel`). A supervisor who
 * sees both screens would have had one word standing for two unrelated things.
 * **Joined** is the ticket's own alternative ("Pending vs Signed up (or
 * Joined)") and collides with nothing.
 */
const INVITE_BADGE_LABEL: Record<'active' | 'pending', string> = {
  pending: 'Pending',
  active: 'Joined',
};

/**
 * The Invite cell: has this person signed up for Magick Agency yet.
 *
 * A component rather than repeated `invite_state` reads inline in
 * the table, so the state is resolved ONCE per row and the colour and the label
 * can never be read from two different resolutions of it.
 *
 * ── Accessible by construction, which is why there is no ARIA here ─────────
 * It reuses the `roleBadge` pill beside it unchanged — same class, same
 * `color-mix` background, a different colour/label pair — and the fact that
 * distinguishes the two states is the rendered WORD, not the colour. So it
 * survives grayscale, a colour-blind reader and a screen reader with no added
 * affordance. An `aria-label` here would only restate the visible text, which
 * is the kind of decoration that makes real labels harder to trust.
 */
function InviteStateBadge({ member }: { member: TenantMember }) {
  const state = member.membership.invite_state;

  /**
   * Absent — an older server, or a cached SPA outliving a rollback — renders a
   * neutral placeholder and NO badge.
   *
   * There is deliberately no display default, because every default is a
   * positive claim made on no evidence, and both directions are wrong in a way
   * this column exists to prevent. `'active'` would stamp a green "Joined" on
   * an invitee who may never have signed in — the precise sentence the ticket
   * was raised to stop the page getting wrong. `'pending'` would accuse
   * established members of never having joined. "We were not told" is a third
   * thing, and the cell says it rather than picking a side.
   *
   * Its twin `inviteNotKnownJoined` keeps defaulting, because a PREDICATE has
   * to answer something: see its docstring for why its direction differs.
   */
  if (state === undefined) {
    return <span className={styles.inviteUnknown} aria-label="Unknown">—</span>;
  }

  const color = INVITE_BADGE_COLOR[state];
  return (
    <span
      className={styles.roleBadge}
      style={{ color, backgroundColor: `color-mix(in srgb, ${color} 14%, transparent)` }}
    >
      {INVITE_BADGE_LABEL[state]}
    </span>
  );
}

/** What to do about a number that was given up (MN14): there is no way back. */
function ReleasedNote() {
  return <span className={styles.pausedNote}>This mobile number is no longer theirs. Remove them and invite them again.</span>;
}

/**
 * The Invite cell of a paused person (docs/mobile-number-sign-in.md MN12, MN13): the word, and the
 * way back beside it, since this is why somebody opens the page for them.
 */
function PausedCell({ member, released, onResume }: {
  member: TenantMember;
  /** See `numberReleased`. */
  released: boolean;
  onResume: (() => void) | null;
}) {
  return (
    <div className={styles.pausedCell}>
      <span className={`${styles.roleBadge} ${styles.pausedBadge}`}>Paused</span>
      {released ? <ReleasedNote /> : onResume && (
        <button type="button" className={styles.linkButton} onClick={onResume}>
          Turn access back on<span className="sr-only"> for {memberName(member)}</span>
        </button>
      )}
    </div>
  );
}

/* ── Team Page ────────────────────────────────── */

/**
 * The Account cell: "All accounts" for a tenant-wide seat (the invite form's words for
 * it), else the account's name once a tenant can hold several, falling back
 * to the id's first eight characters for an account the switcher's list does not
 * carry (an account-scoped viewer sees only their own).
 */
export function accountLabel(accountId: string | null, names: ReadonlyMap<string, string>): string {
  if (!accountId) return 'All accounts';
  return names.get(accountId) ?? accountId.slice(0, 8);
}

/**
 * What Remove takes away, said in the confirmation as the server does it (SEC26): a caller with an
 * organisation-wide seat that may remove people removes every seat the member holds in the
 * organisation; a caller acting through an account seat removes the member from that account only.
 */
export function removalConsequence(orgWide: boolean): string {
  return orgWide
    ? 'They will lose access to this organisation, in every account.'
    : 'They will lose access to this account. Their access to other accounts does not change.';
}

/**
 * Why an admin cannot sign this member out (SEC22a): they also work in an organisation or account
 * the admin does not manage, and a sign-out reaches every organisation.
 */
export function signOutOutsideReach(who: string): string {
  return `You cannot sign ${who} out of all devices: they also work in an organisation or account that you do not manage. `
    + 'They can sign themselves out of all devices from their profile menu.';
}

/**
 * Asked before a paused person's access comes back (MN13): an unused number is given to a new
 * customer after some months, who would then sign in as this person. It gives no reason for the
 * pause, because there are several (MN6, MN12, MN14).
 */
export function resumeQuestion(member: TenantMember): string {
  return `${memberName(member)}’s access is paused. Check that ${personSignIn(member.user)} is still theirs `
    + 'before you turn it back on. If it is not, remove them and invite their new number.';
}

export default function TeamPage() {
  const { tenantId, accountId, role, organisationRole, accounts } = useTenant();
  /* The seat Remove and Sign out are judged on (SEC26): the organisation-wide one when it may
     remove people (sent with no account, as the server then picks it), else the account in view. */
  const removesOrgWide = hasPermission(organisationRole, 'user.remove');
  const invitesOrgWide = hasPermission(organisationRole, 'user.invite');
  const actingAccount = removesOrgWide ? undefined : accountId ?? undefined;
  const accountNames = useMemo(() => new Map(accounts.map((a) => [a.id, a.name])), [accounts]);
  const { members, loading, loaded, error, reload } = useTeam({ includePaused: true });
  const [search, setSearch] = useState('');
  const canInvite = usePermission('user.invite');
  /** Nothing left to sign in with (MN14). Only somebody who may invite is sent the numbers (MN11). */
  const numberReleased = (m: TenantMember) => canInvite && personSignIn(m.user) === null;
  const [showInvite, setShowInvite] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState<TenantMember | null>(null);
  const [removing, setRemoving] = useState(false);
  /** The member about to be signed out of every device (SEC22). */
  const [confirmSignOut, setConfirmSignOut] = useState<TenantMember | null>(null);
  const [signingOut, setSigningOut] = useState(false);
  /** The member whose invitation is being re-issued. See {@link ResendInviteModal}. */
  const [resendFor, setResendFor] = useState<TenantMember | null>(null);
  /** The paused member whose access is about to be turned back on (MN13). */
  const [confirmResume, setConfirmResume] = useState<TenantMember | null>(null);
  const [resuming, setResuming] = useState(false);
  /** The member whose Account access panel is open (AX4). */
  const [accessFor, setAccessFor] = useState<TenantMember | null>(null);
  /** What the last access save did, said where the table is (cleared by the next action). */
  const [notice, setNotice] = useState<string | null>(null);
  /** Why the last role change or removal failed; cleared by the next one that succeeds. */
  const [actionError, setActionError] = useState<string | null>(null);

  const handleRoleChanged = useCallback(() => {
    setActionError(null);
    reload();
  }, [reload]);

  const handleInvited = useCallback(() => {
    setShowInvite(false);
    reload();
  }, [reload]);

  const handleRemove = useCallback(async () => {
    if (!tenantId || !confirmRemove) return;
    setRemoving(true);
    try {
      await removeUserMembership(tenantId, confirmRemove.user.id, actingAccount);
      setConfirmRemove(null);
      setActionError(null);
      reload();
    } catch (err) {
      /* Close the confirmation and say why on the page — the dialog's question
         has been answered, and the member is still on the list beside the error. */
      setConfirmRemove(null);
      setActionError(
        `Could not remove ${memberName(confirmRemove)}: ${errorMessage(err, 'the request failed')}`,
      );
    } finally {
      setRemoving(false);
    }
  }, [tenantId, confirmRemove, reload, actingAccount]);

  const handleSignOut = useCallback(async () => {
    if (!tenantId || !confirmSignOut) return;
    const who = memberName(confirmSignOut);
    setSigningOut(true);
    try {
      await signOutMemberEverywhere(tenantId, confirmSignOut.user.id, actingAccount);
      setActionError(null);
      setNotice(`${who} has been signed out on every device. They can sign in again.`);
    } catch (err) {
      setActionError(errorCode(err) === SIGN_OUT_SEATS_OUTSIDE_REACH
        ? signOutOutsideReach(who)
        : `Could not sign ${who} out: ${errorMessage(err, 'the request failed')}`);
    } finally {
      setConfirmSignOut(null);
      setSigningOut(false);
    }
  }, [tenantId, confirmSignOut, actingAccount]);

  const handleResume = useCallback(async () => {
    if (!tenantId || !confirmResume) return;
    const who = memberName(confirmResume);
    setResuming(true);
    try {
      await resumeMember(tenantId, confirmResume.user.id, invitesOrgWide ? undefined : accountId ?? undefined);
      setActionError(null);
      setNotice(`${who} has access again. They can sign in with their mobile number.`);
    } catch (err) {
      setActionError(`Could not turn ${who}’s access back on: ${phoneRefusal(err) ?? errorMessage(err, 'the request failed')}`);
    } finally {
      // Read again either way: a refusal usually means that somebody else got there first.
      reload();
      setConfirmResume(null);
      setResuming(false);
    }
  }, [tenantId, confirmResume, reload, invitesOrgWide, accountId]);

  // Most access first, by the contract's hierarchy — the one the server enforces —
  // rather than a second ordering kept here. An unknown role reads level 0, last.
  const sortedMembers = useMemo(
    () => [...members].sort((a, b) => getRoleLevel(b.membership.role) - getRoleLevel(a.membership.role)),
    [members],
  );
  const shownMembers = sortedMembers.filter((m) => personMatches(m.user, search));

  if (error) {
    return (
      <div className={styles.page}>
        <PageHeader title="Team" badge={0} />
        <ErrorAlert message={error} onRetry={reload} />
      </div>
    );
  }

  /* Only before the first answer. A reload (after an invite, a role change, a
     removal) keeps the table on screen rather than blanking the page. */
  if (loading && !loaded) {
    return (
      <div className={styles.page}>
        <PageHeader title="Team" />
        <div className={styles.loadingWrap}>
          <LoadingSpinner size="lg" />
        </div>
      </div>
    );
  }

  return (
    <div className={styles.page}>
      <PageHeader
        title="Team"
        badge={members.length}
        actions={
          canInvite ? (
            <button
              type="button"
              className="btn-primary"
              onClick={() => setShowInvite(true)}
            >
              <UserPlus size={14} />
              Invite member
            </button>
          ) : undefined
        }
      />
      <PageDescription
        pageKey="team"
        description="Manage your team members and their access levels. Invite new users, assign roles to control what they can see and do, and remove members when needed."
        tips={[
          'Roles control access: agents take calls and follow up their own missed calls; viewers and operators see campaigns and results and can take calls too (the two roles are the same today); supervisors run an account; admins also create accounts and change people’s access across the organisation.',
          'Account access (in a member’s ⋮ menu) chooses which accounts they can open and their role in each. Supervisors can add or remove agents in their own account.',
          'Everyone you invite gets a link to join your organisation. We email it when we can. When we cannot, you send it yourself.',
        ]}
      />

      {notice && !actionError && (
        <p className={styles.accessNote} role="status" data-testid="team-notice">
          {notice}
        </p>
      )}

      {actionError && (
        <p className="error-text" role="alert" data-testid="team-action-error">
          <ErrorText message={actionError} />
        </p>
      )}

      {members.length > SEARCH_THRESHOLD && (
        /* `ph-no-capture`: a mobile number can be typed here (MN11). */
        <div className="ph-no-capture">
          <label className={styles.search}>
            <Search size={15} aria-hidden="true" />
            <input
              type="search"
              aria-label="Search the team by name, email or mobile number"
              placeholder="Name, email or mobile number"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </label>
          <p className={shownMembers.length === 0 ? styles.searchEmpty : 'sr-only'} role="status">
            {!search.trim() ? '' : shownMembers.length === 0
              ? `Nobody matches “${search.trim()}”.`
              : `${shownMembers.length} of ${members.length} people`}
          </p>
        </div>
      )}

      {members.length === 0 ? (
        <EmptyState
          icon={<Users size={32} />}
          title="No team members"
          description="Invite your team members to collaborate on this organisation."
          action={
            canInvite ? (
              <button
                type="button"
                className="btn-primary"
                onClick={() => setShowInvite(true)}
              >
                <UserPlus size={14} />
                Invite member
              </button>
            ) : undefined
          }
        />
      ) : shownMembers.length > 0 && (
        <div className={styles.tableCard}>
          <div className={styles.tableWrap}>
            <table>
              <thead>
                <tr>
                  {/* Name and email share a column: as two, the table ran past its
                      card at laptop width with the sidebar and Settings list open. */}
                  <th>Name</th>
                  <th>Role</th>
                  {/* "Invite", never "Status": `membership.status` is a
                      different field with different values (`active` /
                      `inactive` / `revoked`), and super-admin's tenant-members
                      table already spends the word on it.

                      Sits beside Role, not beside the "Invited" DATE, so the
                      two headings that share a word-stem are not adjacent —
                      "Invite | Invited" side by side reads as one mistake. It
                      also groups the two facts about a person's access. */}
                  <th>Invite</th>
                  <th>Account</th>
                  {/* Renamed from "Joined": the value below has always been
                      `membership.created_at`, i.e. when the invite was WRITTEN,
                      not when the person signed up. A row for somebody who has
                      never signed in read "Joined 3 days ago" — the exact case
                      this ticket exists for — and the fix is the honest label,
                      not a different value; the Invite column beside it is what
                      actually says whether they have. */}
                  <th>Invited</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {shownMembers.map((m) => (
                  <tr key={m.membership.id}>
                    <td>
                      <div className={styles.nameCell}>
                        <div className={styles.avatar}>
                          {memberName(m).charAt(0).toUpperCase()}
                        </div>
                        <div className={styles.who}>
                          <span className={styles.name}>
                            {m.user.display_name || m.user.email?.split('@')[0] || memberName(m)}
                          </span>
                          <span className={m.user.email ? styles.email : styles.number}>
                            {m.user.email ?? (m.user.phone_e164 && formatSignInNumber(m.user.phone_e164))}
                          </span>
                        </div>
                      </div>
                    </td>
                    <td>
                      <span
                        className={styles.roleBadge}
                        style={{
                          color: getRoleColor(m.membership.role),
                          backgroundColor: `color-mix(in srgb, ${getRoleColor(m.membership.role)} 14%, transparent)`,
                        }}
                      >
                        {getRoleLabel(m.membership.role)}
                      </span>
                    </td>
                    <td>
                      {isPaused(m) ? (
                        <PausedCell
                          member={m}
                          released={numberReleased(m)}
                          onResume={canInvite && role && canManageRole(role, m.membership.role)
                            ? () => { setNotice(null); setConfirmResume(m); }
                            : null}
                        />
                      ) : numberReleased(m) ? (
                        <div className={styles.pausedCell}>
                          <InviteStateBadge member={m} />
                          <ReleasedNote />
                        </div>
                      ) : <InviteStateBadge member={m} />}
                    </td>
                    <td>
                      <span className={styles.account}>
                        {accountLabel(m.membership.account_id, accountNames)}
                      </span>
                    </td>
                    <td>
                      <span className={styles.invited}>
                        {formatRelativeTime(m.membership.created_at)}
                      </span>
                    </td>
                    <td>
                      <MemberActionsMenu
                        member={m}
                        currentRole={role}
                        onRoleChanged={handleRoleChanged}
                        onRoleChangeFailed={setActionError}
                        onRemoveClick={setConfirmRemove}
                        onResendClick={setResendFor}
                        onAccessClick={(m) => { setNotice(null); setAccessFor(m); }}
                        onSignOutClick={(m) => { setNotice(null); setConfirmSignOut(m); }}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {showInvite && (
        <InviteModal
          onClose={() => setShowInvite(false)}
          onInvited={handleInvited}
          onCreated={reload}
        />
      )}

      {resendFor && (
        <ResendInviteModal
          member={resendFor}
          onClose={() => setResendFor(null)}
          onResent={reload}
        />
      )}

      {accessFor && (
        <MemberAccessModal
          member={accessFor}
          currentRole={role}
          onClose={() => setAccessFor(null)}
          onSaved={(message) => {
            setAccessFor(null);
            setActionError(null);
            setNotice(message);
            reload();
          }}
        />
      )}

      <ConfirmDialog
        open={!!confirmRemove}
        title="Remove team member"
        message={`Are you sure you want to remove ${confirmRemove ? memberName(confirmRemove) : ''}? ${removalConsequence(removesOrgWide)}`}
        confirmLabel={removing ? 'Removing...' : 'Remove'}
        danger
        onConfirm={handleRemove}
        onCancel={() => setConfirmRemove(null)}
      />

      <ConfirmDialog
        open={!!confirmResume}
        title="Turn access back on?"
        message={confirmResume ? resumeQuestion(confirmResume) : ''}
        confirmLabel={resuming ? 'Turning on…' : 'Yes, turn it on'}
        disabled={resuming}
        onConfirm={handleResume}
        onCancel={() => setConfirmResume(null)}
      />

      <ConfirmDialog
        open={!!confirmSignOut}
        title="Sign out of all devices"
        message={`Sign ${confirmSignOut ? memberName(confirmSignOut) : ''} out on every device? Their access does not change: they can sign in again straight away.`}
        confirmLabel={signingOut ? 'Signing out...' : 'Sign out'}
        onConfirm={handleSignOut}
        onCancel={() => setConfirmSignOut(null)}
      />
    </div>
  );
}
