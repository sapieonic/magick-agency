import { z } from 'zod';
import { accountIdSchema } from './user.validator.js';

// No telephony-provider schemas: the migrations seed the `telephony_providers` rows, and
// there is no provider CRUD.

export const createPhoneNumberSchema = z.object({
  phone_number: z.string().regex(/^\+[1-9]\d{1,14}$/, 'Must be E.164 format'),
  provider_id: z.string().uuid(),
  label: z.string().max(255).optional(),
  capabilities: z.array(z.string()).optional(),
  region: z.string().max(10).optional(),
  max_concurrent_calls: z.number().int().min(1),
  notes: z.string().optional(),
  // CR6: the tenant credential to pin the number to (a carrier whose tenant-account numbers
  // are added by hand). Omitted or null: the service's own account. The route judges it.
  telephony_credential_id: z.string().uuid().nullable().optional(),
  // docs/gossip.md GS2: the SIP trunk, on the carrier that needs one. The route judges it.
  gossip_trunk_id: z.string().uuid().nullable().optional(),
  // No `pool_eligible` on the wire: there is no pooled number. The column stays
  // in the schema at its default `false`; an unknown key is stripped by Zod, so a
  // client sending it is ignored, not refused.
});

export const updatePhoneNumberSchema = z.object({
  label: z.string().max(255).optional(),
  notes: z.string().optional(),
  status: z.enum(['active', 'retired', 'deleted']).optional(),
  max_concurrent_calls: z.number().int().min(1).optional(),
  // No `pool_eligible`, as in the create schema. No `provider_id` or `telephony_credential_id`
  // either: a number's carrier and its pin never change after it is created (CR6, CR7), and its SIP
  // trunk changes by its own route; Zod
  // strips them, so a client sending them changes nothing.
});

// CR6: move a service-account number onto a tenant's own carrier account (`POST
// /phone-numbers/:id/pin`). The credential is the only field; the route and the repository judge it.
export const pinPhoneNumberSchema = z.object({
  telephony_credential_id: z.string().uuid(),
}).strict();

// docs/gossip.md GS2: put a number on another SIP trunk (`POST /phone-numbers/:id/trunk`).
export const moveNumberToTrunkSchema = z.object({
  gossip_trunk_id: z.string().uuid(),
  restore: z.boolean().optional(),
}).strict();

export const assignPhoneNumberSchema = z.object({
  tenant_id: z.string().uuid(),
  is_default: z.boolean().optional().default(false),
});

// No number-tagging schema: there is no tenant-facing tagging route (an untagged
// number is available to every account of its tenant — `findAvailableForAccount`).

const inboundSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('detach') }),
  z.object({ action: z.literal('move'), route_id: z.string().uuid().transform((id) => id.toLowerCase()) }),
]);

/**
 * `PUT /phone-numbers/organisation/:assignmentId/accounts`, `UpdateNumberAccountsBody` (AN4): at
 * most one entry per account. Ids are lower-cased at the edge (as the account-access validator
 * does): they are compared with the organisation's accounts and routes as text, so an upper-case
 * id would read as another organisation's.
 */
export const numberAccountsSchema = z.discriminatedUnion('used_by', [
  z.object({ used_by: z.literal('all'), inbound: inboundSchema.optional() }),
  z.object({
    used_by: z.literal('accounts'),
    accounts: z.array(z.object({ account_id: accountIdSchema, is_default: z.boolean() }))
      .max(500)
      .refine((list) => new Set(list.map((a) => a.account_id)).size === list.length, { message: 'An account may be listed once' }),
    inbound: inboundSchema.optional(),
  }),
]);
