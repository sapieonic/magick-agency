import { z } from 'zod';
import { INVITE_NAME_MAX_LENGTH } from '@magick-agency/contracts/api/platform/team';

// `agent` (Agency Dialer) is accepted here so an account_admin can
// staff a dialing floor. It sits below `viewer` in ROLE_HIERARCHY, so granting
// it widens nothing — see `src/rbac/roles.ts`. `tenant_owner` remains
// un-assignable through the customer surface (it is set at signup only).
const inviteRole = z.enum(['account_admin', 'operator', 'viewer', 'agent']);

/** An account id, lower-cased: the duplicate checks and the stored rows compare it as text. */
export const accountIdSchema = z.string().uuid().transform((id) => id.toLowerCase());

/** The most accounts one access save or one invite may name. */
export const MAX_ACCESS_ACCOUNTS = 200;

/**
 * `accounts` (AX10) lists several accounts, each with its role; it cannot be given with
 * `account_id`, and an account may appear once.
 *
 * Exactly one of `email` and `phone` (docs/mobile-number-sign-in.md). `phone` is only checked to be
 * text here: `parseSignInNumber` judges it in the route, with an answer the supervisor can act on.
 * A number needs a name (MN7); with an email address `name` is not read.
 */
export const inviteUserSchema = z.object({
  email: z.string().email().optional(),
  phone: z.string().trim().min(1).max(40).optional(),
  name: z.string().trim().optional().catch(undefined),
  role: inviteRole,
  account_id: accountIdSchema.optional(),
  accounts: z.array(z.object({ account_id: accountIdSchema, role: inviteRole }))
    .min(1)
    .max(MAX_ACCESS_ACCOUNTS)
    .optional(),
}).refine((b) => !(b.accounts && b.account_id), {
  message: 'Send either account_id or accounts, not both',
  path: ['accounts'],
}).refine((b) => !b.accounts || new Set(b.accounts.map((a) => a.account_id)).size === b.accounts.length, {
  message: 'An account may be listed once',
  path: ['accounts'],
}).refine((b) => (b.email === undefined) !== (b.phone === undefined), {
  message: 'Send either email or phone',
  path: ['email'],
}).refine((b) => b.phone === undefined || (!!b.name && b.name.length <= INVITE_NAME_MAX_LENGTH), {
  message: `Enter the person's name, at most ${INVITE_NAME_MAX_LENGTH} characters`,
  path: ['name'],
});

export const updateRoleSchema = z.object({
  role: z.enum(['tenant_admin', 'account_admin', 'operator', 'viewer', 'agent']),
});

const accessRole = z.enum(['tenant_admin', 'account_admin', 'operator', 'viewer', 'agent']);

/** `PUT /users/:id/access` (AX4). `accounts` may be empty only from a caller with one
 * account's seat (removing the member from that account); the rule refuses an empty
 * result otherwise. */
/** The `GET`'s `version`, sent back so a save over a change made meanwhile is refused. */
const accessVersion = z.string().min(1).max(128).optional();

export const updateAccessSchema = z.discriminatedUnion('scope', [
  z.object({ scope: z.literal('all'), role: accessRole, version: accessVersion }),
  z.object({
    scope: z.literal('accounts'),
    version: accessVersion,
    accounts: z.array(z.object({ account_id: accountIdSchema, role: accessRole }))
      .max(MAX_ACCESS_ACCOUNTS)
      .refine((list) => new Set(list.map((a) => a.account_id)).size === list.length, {
        message: 'An account may be listed once',
      }),
  }),
]);

export type InviteUserRequest = z.infer<typeof inviteUserSchema>;
export type UpdateRoleRequest = z.infer<typeof updateRoleSchema>;
