import { z } from 'zod';
import { ACCOUNT_NAME_MAX_LENGTH, type CreateAccountBody, type RenameAccountBody } from '@magick-agency/contracts/api/platform/auth';
import { hasInvisibleCharacter } from '../../utils/name-key.js';

/**
 * A name people pick from a list (AA2): trimmed before its length is checked, so "   " is empty,
 * 1 to `max` characters, and no control or invisible characters (`hasInvisibleCharacter`), which
 * would make a name differ from a visible twin in a switcher or a picker. Account names, and campaign template names (CT13), which the New campaign
 * picker lists the same way. `what` names the thing in the refusal ("Account name").
 */
export function visibleNameSchema(max: number, what: string) {
  return z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((name) => !hasInvisibleCharacter(name), {
      message: `${what} cannot contain control or invisible characters`,
    });
}

/**
 * The body of `POST /accounts` and `POST /super-admin/tenants/:id/accounts`
 * (`CreateAccountBody`): the name by {@link visibleNameSchema}.
 */
export const createAccountSchema = z.object({
  name: visibleNameSchema(ACCOUNT_NAME_MAX_LENGTH, 'Account name'),
}) satisfies z.ZodType<CreateAccountBody>;

/** The body of `PUT /accounts/:id` (`RenameAccountBody`, AX1): the create's name rule. */
export const renameAccountSchema = z.object({
  name: visibleNameSchema(ACCOUNT_NAME_MAX_LENGTH, 'Account name'),
}) satisfies z.ZodType<RenameAccountBody>;
