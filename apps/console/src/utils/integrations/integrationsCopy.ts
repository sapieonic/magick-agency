import {
  INTEGRATION_SIGNING_SECRET_PATTERN,
  INTEGRATION_SIGNING_SECRET_SHAPE_MESSAGE,
  MAGICKVOICE_KEY_PATTERN,
  MAGICKVOICE_KEY_SHAPE_MESSAGE,
  type AgencyIntegrationLink,
  type MagickVoiceScope,
} from '../../types/integrations';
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
  /** The server's sentence for a key of the wrong shape (MV7), from the contract. */
  keyShape: MAGICKVOICE_KEY_SHAPE_MESSAGE,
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
  capabilities: 'Features on the MagickVoice account',
  capabilityOn: 'On',
  capabilityOff: 'Off',
  lastChecked: 'Last checked',
  lastWorked: 'Last worked',
  passingProblem: 'The last check did not reach MagickVoice. The link still uses the saved key.',
  notAllowed: 'Only account admins can connect integrations. Ask an account admin to do this.',
  switchedOff: 'Integrations are not switched on for this account. Contact support to switch them on.',
  /** MV19: the flag off with a link already made. */
  switchedOffWithLink:
    'Integrations are not switched on for this account, so nothing is sent to MagickVoice. '
    + 'You can still disconnect to remove the saved key.',
  chooseAccount: 'Integrations belong to one account. Choose an account first.',
  // The webhook receiver and its signing secret (MV106–MV110).
  eventsTitle: 'Delivery updates from MagickVoice',
  eventsHelp:
    'MagickVoice can tell this account when a WhatsApp message is delivered or read, and when an automation finishes. '
    + 'On MagickVoice, add a webhook with the address below, then paste the signing secret it shows you here.',
  receiverLabel: 'Address to paste into MagickVoice',
  receiverMissing: 'The address for MagickVoice is not set up on this server yet. Contact support.',
  copy: 'Copy',
  copied: 'Copied',
  copyFailed: 'Could not copy. Select the address and copy it yourself.',
  secretLabel: 'MagickVoice signing secret',
  secretHelp: 'Copy the signing secret from the webhook on MagickVoice. It is saved securely and is never shown again.',
  /** The server's sentence for a secret of the wrong shape (MV108), from the contract. */
  secretShape: INTEGRATION_SIGNING_SECRET_SHAPE_MESSAGE,
  // MV109 amended (MV120): without a secret only MagickVoice's pushed updates are refused; the regular
  // check with the key still reads them (every `AGENCY_AUTOMATION_EVENTS_SWEEP_SECONDS`, a minute by
  // default, so "a few minutes"), when the key may read events.
  secretNone: 'No signing secret saved. Updates MagickVoice pushes are turned away, but they still arrive '
    + 'through the regular check with your key within a few minutes, if the key can read events.',
  secretSaved: 'Signing secret saved',
  secretFingerprint: 'Fingerprint',
  secretPrevious: 'The secret it replaced is still accepted until',
  saveSecret: 'Save secret',
  savingSecret: 'Saving…',
  replaceSecret: 'Replace secret',
  replaceSecretHelp: 'Paste the new signing secret. The old one keeps working for 24 hours, so you can change MagickVoice before or after. If you replace it again within those 24 hours, the oldest secret stops working at once.',
  removeSecret: 'Remove secret',
  removeSecretTitle: 'Remove the signing secret?',
  removeSecretMessage: 'Updates MagickVoice pushes will be turned away until a new secret is saved. They still arrive '
    + 'through the regular check with your key within a few minutes, if the key can read events. '
    + 'Messages and automations are still sent.',
  secretSavedToast: 'The signing secret is saved.',
  secretRemovedToast: 'The signing secret is removed.',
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

/** The scopes in plain words (`docs/integrations.md` MV17), the page's list of what a key can do. */
export const SCOPE_LABELS: Record<MagickVoiceScope, string> = {
  'messaging.send': 'Send WhatsApp and other messages',
  'messaging.read': 'Read messages and their delivery status',
  'automations.trigger': 'Start automations',
  'automations.read': 'Read automations and how their runs went',
  'events.read': 'Read events (delivery updates, automation results)',
};

/** A scope's words; one this console does not know yet is shown as MagickVoice spelt it. */
export function scopeLabel(scope: string): string {
  return (SCOPE_LABELS as Record<string, string>)[scope] ?? scope;
}

/**
 * The MagickVoice features that matter to this link, in plain words and in this order
 * (`docs/integrations.md` MV17). MagickVoice's `/me` answers its whole governance catalogue by
 * dotted key (`calls.dialer`, `messaging.telegram`, …); every other key is not shown.
 */
export const SHOWN_CAPABILITIES = [
  { key: 'integrations', label: 'Integrations' },
  { key: 'messaging.whatsapp', label: 'WhatsApp messages' },
  { key: 'automations', label: 'Automations' },
] as const;

/**
 * Each shown feature, on or off: on only when MagickVoice says `true`. These are shown, never
 * acted on: whether the link works is the check's result (`link.status`), not a capability (with
 * MagickVoice's governance off, `integrations` can read false for a key that works).
 */
export function capabilityStates(capabilities: Record<string, boolean>): Array<{ key: string; label: string; on: boolean }> {
  return SHOWN_CAPABILITIES.map(({ key, label }) => ({ key, label, on: Object.hasOwn(capabilities, key) && capabilities[key] === true }));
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

/** Whether a pasted signing secret has the shape the server takes (MV108), after trimming what copying adds. */
export function secretLooksRight(value: string): boolean {
  return INTEGRATION_SIGNING_SECRET_PATTERN.test(value.trim());
}
