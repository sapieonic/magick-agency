import type { GossipEdgeStatus, GossipTrunk } from '@magick-agency/contracts/api/platform/super-admin-gossip-trunks';

/** What the SIP trunks page says of a trunk and of the edge, in plain words (docs/gossip.md §3). */

export interface TrunkStatusText {
  label: string;
  tone: 'good' | 'waiting' | 'bad' | 'off';
  /** What to do about it, or null when there is nothing to do. */
  hint: string | null;
}

/** The form's own names for the settings the edge may name in a refusal. */
const FIELD_NAMES: Record<string, string> = {
  host: 'server', port: 'port', transport: 'transport', 'auth.username': 'username', 'auth.password': 'password', 'auth.realm': 'realm',
  'register.expires_s': 'registration time', 'register.contact_user': 'contact user', number_format: 'number format', country_code: 'country code',
  caller_id_header: 'caller ID header', allowed_prefixes: 'allowed prefixes', max_channels: 'calls at once', cps: 'new calls a second',
  'options.interval_s': 'check time',
};

/** The edge keeps what it had when it refuses an edit, or when we cannot send one. */
const OLD_SETTINGS = 'If the trunk was sent before, calls still use its old settings until then.';

function refusedHint(code: string | null, field: string | null): string {
  if (code === 'invalid_trunk_host') return `The server name was not found, or it is not a public address. Edit the trunk and check the server. ${OLD_SETTINGS}`;
  const name = field ? FIELD_NAMES[field] ?? field : null;
  return `${name ? `The SIP edge does not accept the ${name}.` : 'The SIP edge does not accept these settings.'} Edit the trunk.${code ? ` (${code})` : ''} ${OLD_SETTINGS}`;
}

const TENANT_DELETED = 'Its tenant is deleted, so nobody can call on it. Move or delete its numbers, then delete the trunk.';
const NOT_ANSWERING = 'Check the server and port, and that our address is allowed through the firewalls on both sides.';

export function trunkStatusText({ enabled, tenant_deleted, settings, status }: Pick<GossipTrunk, 'enabled' | 'settings' | 'status'> & Partial<Pick<GossipTrunk, 'tenant_deleted'>>): TrunkStatusText {
  // The server says `off` once the edge no longer has it.
  if ((!enabled || tenant_deleted) && status.sync !== 'off') {
    const hint = 'The SIP edge may still have this trunk. It is taken off as soon as the SIP edge can be reached.';
    return status.sync === 'failed'
      ? { label: 'Turning off, trying again', tone: 'waiting', hint: status.code ? `${hint} The last try failed (${status.code}).` : hint }
      : { label: 'Turning off', tone: 'waiting', hint };
  }
  switch (status.sync) {
    case 'off': return { label: 'Off', tone: 'off', hint: tenant_deleted ? TENANT_DELETED : null };
    case 'pending': return { label: 'Not sent yet', tone: 'waiting', hint: 'It is sent as soon as the SIP edge can be reached.' };
    case 'failed': return { label: 'Not sent, trying again', tone: 'waiting', hint: status.code ? `The last try failed (${status.code}).` : null };
    case 'refused': return { label: 'Refused', tone: 'bad', hint: refusedHint(status.code, status.field) };
    case 'password_unreadable':
      return { label: 'Password cannot be read', tone: 'bad', hint: `The trunk is not sent to the SIP edge until this is put right. Edit the trunk and enter the password again. ${OLD_SETTINGS}` };
    case 'synced': break;
  }
  if (status.registration === 'failed') return { label: 'Login failed', tone: 'bad', hint: 'The trunk did not accept our registration. Check the username and password.' };
  if (status.state === 'down') return { label: 'Not answering', tone: 'bad', hint: NOT_ANSWERING };
  if (status.registration === 'registering') return { label: 'Logging in', tone: 'waiting', hint: null };
  // The trunk answers a check without asking who we are: only a registration, or a call, tries the login.
  if (status.state === 'up' && settings.auth.mode === 'digest' && status.registration !== 'registered') {
    return { label: 'Answering, login not tested', tone: 'waiting', hint: 'The username and password are checked only when a call is made. Make a test call before you give its numbers to a tenant.' };
  }
  if (status.state === 'up' || status.registration === 'registered') return { label: 'Working', tone: 'good', hint: null };
  if (!settings.options.enabled) {
    return { label: 'Sent, checks are off', tone: 'off', hint: 'Nobody checks whether this trunk answers. The check is under Advanced settings.' };
  }
  return { label: 'Sent, not checked yet', tone: 'waiting', hint: null };
}

export const TRUNK_TONE_COLOR: Record<TrunkStatusText['tone'], string> = {
  good: 'var(--success)', waiting: 'var(--warning)', bad: 'var(--danger)', off: 'var(--text-muted)',
};

const EDGE_PROBLEM: Record<NonNullable<GossipEdgeStatus['problem']>, string> = {
  unreachable: 'The SIP edge cannot be reached. Calls on these trunks cannot start. Changes are saved and sent once it is back.',
  edge_error: 'The SIP edge answered with an error. Changes are saved and sent again soon.',
  unauthorized: 'The SIP edge refused this server’s token, so nothing can be sent. Check GOSSIP_TOKEN.',
  wrong_consumer: 'This server’s token belongs to another account on the SIP edge, so nothing is sent. Check GOSSIP_CONSUMER and GOSSIP_TOKEN.',
  source_error: 'The trunks could not be read from the database, or the key for their passwords could not be reached, so nothing was sent. It is tried again soon.',
  internal_error: 'The last send failed. It is tried again soon.',
};

/** The banner above the list; null when all is well. */
export function edgeProblemText(edge: GossipEdgeStatus): string | null {
  if (edge.sync === 'failing' && edge.problem) return EDGE_PROBLEM[edge.problem];
  if (!edge.reachable) return EDGE_PROBLEM.unreachable;
  if (edge.sync === 'stopped') return 'Trunks are not being sent from this server right now.';
  if (edge.contested) {
    return 'Somebody else keeps changing our trunks on the SIP edge. Most likely another server uses the same account there, and each removes the other’s trunks. Give each its own GOSSIP_CONSUMER and GOSSIP_TOKEN.';
  }
  if (edge.draining) return 'The SIP edge is finishing its calls before a restart and takes no new ones. The trunks are sent again after it.';
  return null;
}
