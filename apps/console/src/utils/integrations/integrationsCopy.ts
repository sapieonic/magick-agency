import { MAGICKVOICE_KEY_PATTERN, type AgencyIntegrationLink, type MagickVoiceScope } from '../../types/integrations';
import { dateFormatter, formatDayMonth, upperDayPeriod } from '../format/date';

/**
 * Settings › Integrations (`docs/integrations.md` §4): the words of the page, in simple Indian
 * English with British spelling (AS15). The server owns the words of a failed check
 * (`last_error.message`) and of a refused key; these are the page's own.
 */
export const INTEGRATIONS_COPY = {
  title: 'Integrations',
  description: 'Connect this account to other services so that calls here can act there.',
  forbidden: 'Only account admins can connect integrations.',
  loadFailed: 'Could not load the integrations. Try again in a moment.',
  mvName: 'MagickVoice',
  mvBlurb: 'Send WhatsApp messages and start MagickVoice automations after calls in this account.',
  notConnected: 'Not connected',
  connected: 'Connected',
  failed: 'Not working',
  keyLabel: 'MagickVoice integration key',
  keyHelp: 'Make an integration on MagickVoice and copy its key. It starts with mvk_live_. The key is saved securely and is never shown again.',
  keyShape: 'This does not look like a MagickVoice key. A key starts with mvk_live_ followed by 40 characters (0 to 9 and a to f).',
  connect: 'Connect',
  connecting: 'Checking the key…',
  checking: 'Checking with MagickVoice…',
  recheck: 'Re-check',
  tryAgain: 'Try again',
  replaceKey: 'Replace key',
  replaceHelp: 'Paste a new key for the same MagickVoice integration. The old key stops being used here.',
  saveKey: 'Save new key',
  cancel: 'Cancel',
  disconnect: 'Disconnect',
  disconnectTitle: 'Disconnect MagickVoice?',
  disconnectMessage:
    'This removes the key from this account, and nothing more will be sent to MagickVoice from here. '
    + 'It does not delete the key on MagickVoice. Revoke it there if you no longer need it.',
  connectedToast: 'MagickVoice is connected.',
  replacedToast: 'The new key is saved.',
  disconnectedToast: 'MagickVoice is disconnected.',
  checkedOk: 'MagickVoice accepted the key.',
  integration: 'Integration',
  account: 'MagickVoice account',
  key: 'Key',
  scopes: 'What this key can do',
  noScopes: 'Nothing yet',
  capabilities: 'Switched on for the account',
  noCapabilities: 'Nothing switched on',
  lastChecked: 'Last checked',
  lastWorked: 'Last worked',
  passingProblem: 'The last check did not reach MagickVoice. The link still uses the saved key.',
  notAllowed: 'Only account admins can connect integrations. Ask an account admin to do this.',
  switchedOff: 'Integrations are not switched on for this account. Contact support to switch them on.',
  chooseAccount: 'Integrations belong to one account. Choose an account first.',
} as const;

/** A refusal retrying cannot fix: the reader's role, the flag, or no account chosen. */
export type FinalRefusal = 'forbidden' | 'feature_disabled' | 'account_scope_required';

/** The refusal's own words when retrying cannot help, else null (the caller's message stands). */
export function finalRefusalMessage(kind: FinalRefusal | null): string | null {
  if (kind === 'forbidden') return INTEGRATIONS_COPY.notAllowed;
  if (kind === 'feature_disabled') return INTEGRATIONS_COPY.switchedOff;
  if (kind === 'account_scope_required') return INTEGRATIONS_COPY.chooseAccount;
  return null;
}

/** Which final refusal an error is, from its status and code (`ApiError.statusCode` and `details.code`). */
export function finalRefusalOf(status: number | null, code: string | null): FinalRefusal | null {
  if (code === 'feature_disabled') return 'feature_disabled';
  if (code === 'account_scope_required') return 'account_scope_required';
  if (status === 403) return 'forbidden';
  return null;
}

/** The scopes in plain words (contract notes §3), the page's list of what a key can do. */
export const SCOPE_LABELS: Record<MagickVoiceScope, string> = {
  'messaging.send': 'Send WhatsApp and other messages',
  'messaging.read': 'Read messages and their delivery status',
  'automations.trigger': 'Start automations',
  'events.read': 'Read events (delivery updates, automation results)',
};

/** A scope's words; one this console does not know yet is shown as MagickVoice spelt it. */
export function scopeLabel(scope: string): string {
  return (SCOPE_LABELS as Record<string, string>)[scope] ?? scope;
}

/** Capabilities in plain words; any other is shown as MagickVoice spelt it. */
const CAPABILITY_LABELS: Record<string, string> = {
  integrations: 'Integrations',
  whatsapp: 'WhatsApp',
  automations: 'Automations',
};

/** The capabilities switched on, in words. */
export function capabilityLabels(capabilities: Record<string, boolean>): string[] {
  return Object.entries(capabilities).filter(([, on]) => on).map(([key]) => CAPABILITY_LABELS[key] ?? key);
}

const CLOCK: Intl.DateTimeFormatOptions = { hour: 'numeric', minute: '2-digit' };

/** "20 Nov, 3:00 PM", on the reader's clock. */
export function formatCheckedAt(iso: string): string {
  const date = new Date(iso);
  return `${formatDayMonth(date)}, ${upperDayPeriod(dateFormatter(CLOCK).format(date))}`;
}

/** The key the admin pasted, trimmed of what copying adds around it. */
export function cleanKey(raw: string): string {
  return raw.trim();
}

export function keyLooksRight(raw: string): boolean {
  return MAGICKVOICE_KEY_PATTERN.test(cleanKey(raw));
}

/** The status line under the name. */
export function statusLabel(link: AgencyIntegrationLink | null): string {
  if (!link) return INTEGRATIONS_COPY.notConnected;
  return link.status === 'failed' ? INTEGRATIONS_COPY.failed : INTEGRATIONS_COPY.connected;
}
