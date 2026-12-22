import { useState, useCallback, useEffect, useId, useRef, useLayoutEffect, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { Building2, ChevronDown, LogOut, MoreVertical, Send, Shield, Trash2 } from 'lucide-react';
import { canManageRole, roleAllowsPhoneOnly } from '@magick-agency/contracts/rbac';
import { ROLE_NEEDS_EMAIL } from '@magick-agency/contracts/api/platform/team';
import { personLabel } from '@magick-agency/domain/sign-in-number';
import { usePermission } from '../../hooks/usePermission';
import { useTenant } from '../../contexts/TenantContext';
import { updateUserRole } from '../../api/users';
import type { TenantMember, UpdateRoleInput } from '../../types/team';
import type { Role } from '../../types/auth';
import { CHANGE_ROLES, getRoleColor, getRoleDescription } from './teamRoles';
import { invitationIsResendable } from './teamInvites';
import { ACCESS_REFUSAL_WORDS } from './accountAccess';
import { errorCode } from '../../utils/agencyErrors';
import styles from './TeamPage.module.css';

/** How a member is named in a sentence about them: their name, else their address or number's ending. */
export function memberName(member: TenantMember): string {
  return personLabel(member.user) ?? 'This person';
}

/** Somebody with no email address: an agent, and nothing else (docs/mobile-number-sign-in.md MN3). */
export function isPhoneOnly(member: TenantMember): boolean {
  return member.user.email === null;
}

/** A seat nobody has signed in to for long enough that it was paused (MN12). */
export function isPaused(member: TenantMember): boolean {
  return member.membership.status === 'inactive' && Boolean(member.membership.paused_at);
}

/** The thrown error's own message, or a fallback when it carries none. */
export function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

export interface MemberActionsMenuProps {
  member: TenantMember;
  currentRole: Role | undefined;
  onRoleChanged: () => void;
  /** The role change was refused; `message` is the sentence to show. */
  onRoleChangeFailed: (message: string) => void;
  onRemoveClick: (member: TenantMember) => void;
  onResendClick: (member: TenantMember) => void;
  /** Open the member's Account access panel (AX4). Absent: the item is not offered. */
  onAccessClick?: (member: TenantMember) => void;
  /**
   * Ask to sign the member out on every device (SEC22). Offered with Remove (the same permission
   * and the same reach on the server). Absent: the item is not offered.
   */
  onSignOutClick?: (member: TenantMember) => void;
}

export function MemberActionsMenu({
  member,
  currentRole,
  onRoleChanged,
  onRoleChangeFailed,
  onRemoveClick,
  onResendClick,
  onAccessClick,
  onSignOutClick,
}: MemberActionsMenuProps) {
  const { tenantId } = useTenant();
  // A paused person is turned back on or removed; the rest waits until they are back (MN12).
  const paused = isPaused(member);
  const phoneOnly = isPhoneOnly(member);
  const canUpdateRole = usePermission('user.update_role') && !paused;
  const canRemove = usePermission('user.remove');
  /* `user.invite` rather than a permission of its own: the server guards
     `POST /invites/resend` with exactly that, on the reasoning that re-issuing an
     invitation is the same act as issuing one. A menu item behind a looser check
     than the route would 403 on arrival. */
  const canResend = usePermission('user.invite') && invitationIsResendable(member);
  /* `user.manage_access` floors at supervisor; a supervisor is offered it for agents only,
     as the server allows (AX5). The panel itself says when nothing can be changed. */
  const canManageAccess = usePermission('user.manage_access') && !paused
    && onAccessClick !== undefined
    && (currentRole !== 'account_admin' || member.membership.role === 'agent');
  const [open, setOpen] = useState(false);
  const [roleMenuOpen, setRoleMenuOpen] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [menuStyle, setMenuStyle] = useState<CSSProperties>({});
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();

  // The contract's rule, the one the server applies: strictly higher in
  // `ROLE_HIERARCHY` (`agent` sits below `viewer`). No resolved role acts on nobody.
  const canActOn = currentRole !== undefined && canManageRole(currentRole, member.membership.role);
  const assignable = currentRole
    ? CHANGE_ROLES.filter((r) => canManageRole(currentRole, r.value) && r.value !== member.membership.role
      && (!phoneOnly || roleAllowsPhoneOnly(r.value)))
    : [];

  const closeMenu = useCallback(() => {
    setOpen(false);
    setRoleMenuOpen(false);
  }, []);

  // Position the menu in the viewport (portaled) so table overflow cannot clip it.
  // Prefer below the trigger; flip above when there isn't enough room.
  const reposition = useCallback(() => {
    const btn = buttonRef.current;
    const menu = menuRef.current;
    if (!btn || !menu) return;

    const rect = btn.getBoundingClientRect();
    const menuHeight = menu.offsetHeight;
    const pad = 8;
    const gap = 4;
    const spaceBelow = window.innerHeight - rect.bottom - pad;
    const placeAbove = spaceBelow < menuHeight && rect.top - pad >= menuHeight + gap;
    const top = placeAbove ? rect.top - menuHeight - gap : rect.bottom + gap;
    const right = Math.max(pad, window.innerWidth - rect.right);

    setMenuStyle({
      position: 'fixed',
      top: `${Math.max(pad, top)}px`,
      right: `${right}px`,
      left: 'auto',
    });
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    reposition();
    const onReposition = () => reposition();
    window.addEventListener('resize', onReposition);
    // Capture scroll from nested overflow containers (table wrap, page content).
    window.addEventListener('scroll', onReposition, true);
    return () => {
      window.removeEventListener('resize', onReposition);
      window.removeEventListener('scroll', onReposition, true);
    };
  }, [open, roleMenuOpen, reposition]);

  /*
    Dismissal, as the station's menu does it (QA team:ux:31465a4f9b). Escape closes the menu and
    gives focus back to the ⋮ button. A press outside closes it and is NOT swallowed: there is no
    full-screen backdrop any more (the one there was ate the first click, so Invite member needed
    two), only a document listener that lets the press go on to whatever it landed on.
  */
  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (menuRef.current?.contains(target)) return;
      if (buttonRef.current?.contains(target)) return;
      closeMenu();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      closeMenu();
      buttonRef.current?.focus();
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open, closeMenu]);

  const handleRoleChange = async (newRole: Role) => {
    if (!tenantId) return;
    setUpdating(true);
    try {
      await updateUserRole(tenantId, member.user.id, {
        role: newRole as UpdateRoleInput['role'],
      });
      onRoleChanged();
    } catch (err) {
      /* Said, not swallowed: nothing reloads on this path, so a silent failure
         left the old badge on screen reading as a change still on its way. */
      onRoleChangeFailed(
        `Could not change ${memberName(member)}’s role: ${errorCode(err) === ROLE_NEEDS_EMAIL
          ? ACCESS_REFUSAL_WORDS.email_required
          : errorMessage(err, 'the request failed')}`,
      );
    } finally {
      setUpdating(false);
      closeMenu();
    }
  };

  if (!canActOn || (!canUpdateRole && !canRemove && !canResend && !canManageAccess)) {
    return null;
  }

  return (
    <div className={styles.actionsWrap}>
      <button
        type="button"
        className={styles.actionsButton}
        ref={buttonRef}
        aria-label="Member actions"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => {
          if (open) closeMenu();
          else { setOpen(true); setRoleMenuOpen(false); }
        }}
        disabled={updating}
      >
        <MoreVertical size={16} />
      </button>
      {open && createPortal(
        <>
          <div
            className={styles.actionsMenu}
            ref={menuRef}
            style={menuStyle}
            role="menu"
            aria-label="Member actions"
          >
            {canUpdateRole && (
              <div className={styles.actionsSubWrap}>
                <button
                  type="button"
                  className={styles.actionsItem}
                  role="menuitem"
                  onClick={() => setRoleMenuOpen(!roleMenuOpen)}
                >
                  <Shield size={14} />
                  Change role
                  <ChevronDown size={12} className={styles.actionsChevron} />
                </button>
                {roleMenuOpen && (
                  <div className={styles.roleSubmenu}>
                    {phoneOnly && <p className={styles.roleNote}>{ACCESS_REFUSAL_WORDS.email_required}</p>}
                    {assignable.map((r) => {
                      // Named by the role, described by what it can do.
                      const optionId = `${menuId}-${r.value}`;
                      return (
                        <button
                          key={r.value}
                          type="button"
                          className={styles.roleOption}
                          role="menuitem"
                          aria-labelledby={`${optionId}-label`}
                          aria-describedby={`${optionId}-description`}
                          onClick={() => handleRoleChange(r.value)}
                          disabled={updating}
                        >
                          <span
                            className={styles.roleOptionDot}
                            style={{ backgroundColor: getRoleColor(r.value) }}
                          />
                          <span className={styles.roleOptionText}>
                            <span id={`${optionId}-label`}>{r.label}</span>
                            <span id={`${optionId}-description`} className={styles.roleOptionDescription}>
                              {getRoleDescription(r.value)}
                            </span>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
            {canManageAccess && (
              <button
                type="button"
                className={styles.actionsItem}
                role="menuitem"
                onClick={() => { onAccessClick?.(member); closeMenu(); }}
              >
                <Building2 size={14} />
                Account access
              </button>
            )}
            {canResend && (
              /* Above Remove, and deliberately: deleting the membership was the
                 ONLY way out of an expired invitation before this existed, so the
                 recovery has to sit where the workaround was reached for. */
              <button
                type="button"
                className={styles.actionsItem}
                role="menuitem"
                onClick={() => { onResendClick(member); closeMenu(); }}
              >
                <Send size={14} />
                {phoneOnly ? 'New invitation link' : 'Resend invite'}
              </button>
            )}
            {canRemove && !paused && onSignOutClick && (
              <button
                type="button"
                className={styles.actionsItem}
                role="menuitem"
                onClick={() => { onSignOutClick(member); closeMenu(); }}
              >
                <LogOut size={14} />
                Sign out of all devices
              </button>
            )}
            {canRemove && (
              <button
                type="button"
                className={`${styles.actionsItem} ${styles.actionsItemDanger}`}
                role="menuitem"
                onClick={() => { onRemoveClick(member); closeMenu(); }}
              >
                <Trash2 size={14} />
                Remove
              </button>
            )}
          </div>
        </>,
        document.body,
      )}
    </div>
  );
}
