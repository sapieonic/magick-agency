// A trunk's settings as the super-admin form sends them (docs/gossip.md §2): the edge's own fields
// and limits, checked here so a mistake is said beside its field; the edge checks them again. The
// password travels beside the settings, never in them, so nothing that stores or shows settings can
// hold it.
import { z } from 'zod';
import type { GossipTrunkSettings } from '@magick-agency/contracts/api/platform/super-admin-gossip-trunks';

const whole = (what: string, min: number, max: number) =>
  z.number({ invalid_type_error: `${what} must be a number`, required_error: `Enter ${what.toLowerCase()}` })
    .int(`${what} must be a whole number`).min(min, `${what} must be ${min} or more`).max(max, `${what} must be ${max} or less`);

/** The names and characters the edge takes in a username and a contact user. */
const SIP_USER = /^[A-Za-z0-9_.+-]+$/;
const SIP_USER_MESSAGE = 'Use letters, digits and _ . + - only';

const DNS_LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/i;

/** A DNS name or an IPv4 address, nothing around it: no scheme, port, path or spaces. */
function isHost(value: string): boolean {
  if (/^[0-9.]+$/.test(value)) {
    const parts = value.split('.');
    return parts.length === 4 && parts.every((p) => /^(0|[1-9][0-9]{0,2})$/.test(p) && Number(p) <= 255);
  }
  return value.length <= 253 && value.split('.').every((l) => DNS_LABEL.test(l));
}

export const gossipTrunkSettingsSchema = z.object({
  host: z.string().trim().min(1, 'Enter the SIP server').refine((v) => v === '' || isHost(v), 'Enter a host name or an IPv4 address, without sip: or a port'),
  port: whole('Port', 1, 65535),
  transport: z.enum(['udp', 'tcp']),
  auth: z.object({
    mode: z.enum(['ip', 'digest']),
    username: z.string().trim().min(1, 'Enter the username').max(128, 'The username is too long').regex(SIP_USER, SIP_USER_MESSAGE).optional(),
    realm: z.string().trim().min(1).max(256, 'The realm is too long').regex(/^[\x20-\x7e]+$/, 'The realm has characters that cannot be used').optional(),
  }).strict(),
  register: z.object({
    enabled: z.boolean(),
    expires_s: whole('Register again after', 60, 86_400).optional(),
    contact_user: z.string().trim().min(1).max(64, 'The contact user is too long').regex(SIP_USER, SIP_USER_MESSAGE).optional(),
  }).strict(),
  number_format: z.enum(['e164_plus', 'e164_digits', 'national_0', 'national']),
  country_code: z.string().trim().regex(/^[1-9][0-9]{0,2}$/, 'Enter the country code without +, for example 91'),
  caller_id_header: z.enum(['from', 'p_asserted_identity', 'p_preferred_identity']),
  allowed_prefixes: z.array(z.string().trim().regex(/^\+[0-9]{1,15}$/, 'Each prefix is + and digits, for example +91')).max(64, 'At most 64 prefixes'),
  max_channels: whole('Calls at once', 1, 10_000),
  cps: z.number({ invalid_type_error: 'New calls a second must be a number', required_error: 'Enter new calls a second' })
    .positive('New calls a second must be more than 0').max(1000, 'New calls a second must be 1000 or less'),
  options: z.object({ enabled: z.boolean(), interval_s: whole('Check every', 10, 300) }).strict(),
}).strict().superRefine((s, ctx) => {
  if (s.auth.mode === 'digest' && s.auth.username === undefined) {
    ctx.addIssue({ code: 'custom', path: ['auth', 'username'], message: 'Enter the username' });
  }
  if (s.auth.mode === 'ip') {
    for (const field of ['username', 'realm'] as const) {
      if (s.auth[field] !== undefined) ctx.addIssue({ code: 'custom', path: ['auth', field], message: 'Used only when the trunk asks for a username and password' });
    }
    if (s.register.enabled) {
      ctx.addIssue({ code: 'custom', path: ['register', 'enabled'], message: 'Registration needs a username and password' });
    }
  }
}) satisfies z.ZodType<GossipTrunkSettings, z.ZodTypeDef, unknown>;

/** As the edge takes it. Its own message, so no issue ever carries what was typed. */
const passwordSchema = z.string().min(1, 'Enter the password').max(256, 'The password is too long')
  // eslint-disable-next-line no-control-regex
  .refine((v) => !/[\x00-\x1f\x7f]/.test(v), 'The password has characters that cannot be used');

const label = z.string().trim().min(1, 'Enter a name').max(100, 'The name is too long')
  // Control characters, line breaks and the marks that turn text round: the name could read as another.
  .refine((v) => !/[\p{Cc}\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]/u.test(v), 'The name has characters that cannot be used');

const passwordRules = (b: { settings: { auth: { mode: 'ip' | 'digest' } }; password?: string | undefined }, ctx: z.RefinementCtx): void => {
  if (b.settings.auth.mode === 'ip' && b.password !== undefined) {
    ctx.addIssue({ code: 'custom', path: ['password'], message: 'A trunk that trusts our address has no password' });
  }
};

export const createGossipTrunkSchema = z.object({
  label,
  tenant_id: z.string().uuid('Choose an organisation').nullable(),
  enabled: z.boolean(),
  settings: gossipTrunkSettingsSchema,
  password: passwordSchema.optional(),
}).strict().superRefine(passwordRules);

export const updateGossipTrunkSchema = z.object({
  label,
  enabled: z.boolean(),
  settings: gossipTrunkSettingsSchema,
  password: passwordSchema.optional(),
  expected_updated_at: z.string().datetime(),
}).strict().superRefine(passwordRules);

export type CreateGossipTrunkInput = z.infer<typeof createGossipTrunkSchema>;
export type UpdateGossipTrunkInput = z.infer<typeof updateGossipTrunkSchema>;
