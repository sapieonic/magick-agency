import type {
  NumberAccountsErrorCode,
  NumberCampaignUse,
  NumberInboundAction,
  OrganisationPhoneNumber,
  UpdateNumberAccountsBody,
} from '@magick-agency/contracts/api/agency/phone-numbers';

/**
 * Settings › Phone numbers on the console side (docs/decisions.md AN3–AN11). The server decides
 * who may use a number; these only shape the page and the edit panel, so a shared number never
 * reads as dedicated (or the other way round) and a save says what it takes away before it is
 * pressed.
 */

/** The panel's form: "All accounts", or ticked accounts, each with whether it is that account's default. */
export interface NumberAccountsDraft {
  scope: 'all' | 'accounts';
  /** Ticked accounts by id; the value is "this number is the account's default". */
  ticked: Record<string, boolean>;
}

export function draftFrom(number: Pick<OrganisationPhoneNumber, 'used_by' | 'accounts'>): NumberAccountsDraft {
  const ticked: Record<string, boolean> = {};
  if (number.used_by === 'accounts') {
    for (const a of number.accounts) ticked[a.account_id] = a.is_default;
  }
  return { scope: number.used_by === 'accounts' ? 'accounts' : 'all', ticked };
}

export function tickedIds(draft: NumberAccountsDraft): string[] {
  return Object.keys(draft.ticked).sort();
}

/** Whether the draft differs from what the number has: the scope, the ticked accounts or a default. */
export function draftChanged(number: Pick<OrganisationPhoneNumber, 'used_by' | 'accounts'>, draft: NumberAccountsDraft): boolean {
  const saved = draftFrom(number);
  if (saved.scope !== draft.scope) return true;
  if (draft.scope === 'all') return false;
  const a = tickedIds(saved);
  const b = tickedIds(draft);
  if (a.length !== b.length || a.some((id, i) => id !== b[i])) return true;
  return b.some((id) => saved.ticked[id] !== draft.ticked[id]);
}

/** The request body for a draft, with the inbound route's choice when the route loses the number. */
export function bodyFrom(draft: NumberAccountsDraft, inbound: NumberInboundAction | null): UpdateNumberAccountsBody {
  const route = inbound ? { inbound } : {};
  if (draft.scope === 'all') return { used_by: 'all', ...route };
  return {
    used_by: 'accounts',
    accounts: tickedIds(draft).map((account_id) => ({ account_id, is_default: draft.ticked[account_id] === true })),
    ...route,
  };
}

/**
 * Shared numbers and dedicated numbers, apart (Manas, 17 Dec 2026: a dedicated number must
 * never read as part of the shared pool). With `accountId`, only the numbers that account may
 * use: every shared one, and the dedicated ones that name it.
 */
export function groupNumbers(
  numbers: readonly OrganisationPhoneNumber[],
  accountId: string | null,
): { shared: OrganisationPhoneNumber[]; dedicated: OrganisationPhoneNumber[] } {
  const shared: OrganisationPhoneNumber[] = [];
  const dedicated: OrganisationPhoneNumber[] = [];
  for (const n of numbers) {
    if (n.used_by === 'accounts') {
      if (accountId === null || n.accounts.some((a) => a.account_id === accountId)) dedicated.push(n);
    } else {
      shared.push(n);
    }
  }
  return { shared, dedicated };
}

/** Each account's default number now, by account id (from the organisation's list). */
export function accountDefaults(
  numbers: readonly OrganisationPhoneNumber[],
): Map<string, { assignmentId: string; phoneNumber: string }> {
  const out = new Map<string, { assignmentId: string; phoneNumber: string }>();
  for (const n of numbers) {
    for (const a of n.accounts) {
      if (a.is_default) out.set(a.account_id, { assignmentId: n.assignment_id, phoneNumber: n.phone_number });
    }
  }
  return out;
}

/** The accounts whose default this number is now, and will not be after the save. */
export function defaultsLost(number: Pick<OrganisationPhoneNumber, 'accounts'>, draft: NumberAccountsDraft): string[] {
  return number.accounts
    .filter((a) => a.is_default && !(draft.scope === 'accounts' && draft.ticked[a.account_id] === true))
    .map((a) => a.account_name);
}

/** Campaigns that would lose the number, grouped by their account, in the order they came. */
export function campaignsByAccount(
  campaigns: readonly NumberCampaignUse[],
): Array<{ accountId: string; accountName: string; campaigns: NumberCampaignUse[] }> {
  const groups = new Map<string, { accountId: string; accountName: string; campaigns: NumberCampaignUse[] }>();
  for (const c of campaigns) {
    const group = groups.get(c.account_id) ?? { accountId: c.account_id, accountName: c.account_name, campaigns: [] };
    group.campaigns.push(c);
    groups.set(c.account_id, group);
  }
  return [...groups.values()];
}

/** "2 campaigns in Sales West use this number. They will stop dialling from it." */
export function campaignLossSentence(count: number, accountName: string): string {
  return count === 1
    ? `1 campaign in ${accountName} uses this number. It will stop dialling from it.`
    : `${count} campaigns in ${accountName} use this number. They will stop dialling from it.`;
}

/** "Sales West", "Sales West and Pune", "Sales West, Pune and Delhi". */
export function namesInWords(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/** A refused save, in plain words (`NUMBER_ACCOUNTS_ERROR_CODES`). */
export const NUMBER_ACCOUNTS_REFUSAL_WORDS: Record<NumberAccountsErrorCode, string> = {
  account_not_found: 'One of the accounts you ticked is no longer in your organisation. Close this and open the number again.',
  no_accounts: 'Tick at least one account, or choose All accounts.',
  default_not_ticked: 'A number can only be the default for an account you have ticked.',
  inbound_route_affected:
    'An inbound route in an account that will lose this number still answers it. Choose what happens to that route, then save again.',
  move_target_invalid:
    'That route can’t take this number any more. Choose another route, or take the number off its route.',
};

/** Said when the server refuses the caller (403): the role, or a seat that covers one account only. */
export const NUMBER_ACCOUNTS_FORBIDDEN =
  'You can’t change who uses this number. Only an admin with access to the whole organisation can.';
