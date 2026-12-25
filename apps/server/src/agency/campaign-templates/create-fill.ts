/*
 * A campaign create filled in from a template (docs/campaign-templates.md CT8, CT9, CT18), with
 * `agency_campaign_templates_enabled` on for the account. The public create route
 * (`POST /proxy/agency/campaigns`) runs it before its checks, so they judge the body the
 * campaign is stored with; with the flag off it is never called and the create is what it was.
 *
 *  - The settings come from {@link resolveEffectiveTemplate}, by `template_id`: a template's id,
 *    that template; `null`, no template, the built-in settings alone (New campaign's "Built-in
 *    settings"); the key absent, the account's default chain (the account's default, the
 *    organisation's, built-in), for an API caller that names nothing.
 *  - A section the body leaves out (none of its fields sent) is the filled-in section, whole.
 *  - A section the body sends is kept as sent, an empty outcome list included; a field of it the
 *    body leaves out is that field's BUILT-IN value (the domain's `withBuiltinFields`: a section is
 *    won whole, and absent means built-in), so the stored row is what `template_source` says. The
 *    built-in hours are New campaign's `Asia/Kolkata` (CT18), not the column's `UTC`.
 *  - `template_source` (CT9) is the record's one computation (`templateSourceFor`), on the body as
 *    the campaign will store it (`storedSettingValues`: caller IDs and script texts trimmed): per
 *    section the filled-in source, or `campaign` where it differs, and the fill-in's notes.
 *
 * The body is the caller's; it is never mutated (a new object is returned).
 */
import { builtinTemplateSections, sectionSent, withBuiltinFields, type CompleteTemplateSections } from '@magick-agency/domain/campaign-templates';
import { rulesWithMissingCodes } from '@magick-agency/domain/automation-rules';
import type { AgencyCampaignTemplateNote } from '@magick-agency/contracts/agency';
import {
  AGENCY_CAMPAIGN_TEMPLATE_SECTION_KEYS,
  AGENCY_CAMPAIGN_TEMPLATE_SECTIONS,
  type AgencyCampaignTemplateConfig,
  type AgencyCampaignTemplateSource,
} from '@magick-agency/contracts/api/agency/campaign-templates';
import { resolveEffectiveTemplate, type TemplateAccountScope } from './resolve-effective.js';
import { templateSourceFor } from './template-source.js';
import { storedSettingValues } from '../campaign-stored-values.js';
import { UUID_RE } from '../../utils/uuid.js';

/** The fields the server writes or reads for the fill-in, never stored as sent. */
export const CREATE_TEMPLATE_KEYS = ['template_id', 'template_source'] as const;

/**
 * The create body with `template_id` and `template_source` taken out: the first is read here,
 * the second is the server's to write (CT9). Anything but a plain object is returned as it is (the
 * create's own checks answer it). A body with neither is returned as the same object.
 */
export function withoutTemplateKeys(body: unknown): unknown {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return body;
  if (!CREATE_TEMPLATE_KEYS.some((k) => Object.hasOwn(body, k))) return body;
  const out = { ...(body as Record<string, unknown>) };
  for (const k of CREATE_TEMPLATE_KEYS) delete out[k];
  return out;
}

/** The create body's sections filled in (module note). Pure; `sent` is not mutated. */
export function filledCreateBody(
  sent: Record<string, unknown>,
  config: AgencyCampaignTemplateConfig,
  builtin: CompleteTemplateSections = builtinTemplateSections(),
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...sent };
  const filled = config as Record<string, unknown>;
  for (const key of AGENCY_CAMPAIGN_TEMPLATE_SECTION_KEYS) {
    if (sectionSent(key, sent)) {
      // Sent: kept as sent, its absent fields built-in (the domain's one statement of that rule).
      Object.assign(out, withBuiltinFields(key, sent, builtin));
    } else {
      for (const f of AGENCY_CAMPAIGN_TEMPLATE_SECTIONS[key] as readonly string[]) out[f] = structuredClone(filled[f]);
    }
  }
  return out;
}

/**
 * MV35 at the create: the filled-in automation rules judged against the body's FINAL outcome list.
 * The fill-in (`resolveTemplateSections`) drops the rules its own filled-in catalog cannot fire,
 * but a body that sends its own outcomes and not the automations keeps the template's rules beside
 * an outcome list they were never judged against, and the create would refuse rules the caller never
 * wrote. So, when the body did not send `automation_rules`, the rules naming a code the final list
 * lacks are left out here, and their ids returned for the `automation_codes_missing` note. Rules the
 * body sent are its own and are judged by the create's checks as sent. Pure; `body` is not mutated.
 */
export function withFireableTemplateRules(
  sent: Record<string, unknown>,
  body: Record<string, unknown>,
): { body: Record<string, unknown>; dropped: string[] } {
  if (sectionSent('automations', sent)) return { body, dropped: [] };
  const rules = body['automation_rules'];
  const missing = rulesWithMissingCodes(rules, body['disposition_catalog']);
  if (!Array.isArray(rules) || missing.length === 0) return { body, dropped: [] };
  const drop = new Set(missing.map((m) => m.index));
  return { body: { ...body, automation_rules: rules.filter((_, i) => !drop.has(i)) }, dropped: missing.map((m) => m.id) };
}

/** `notes` with `rules` added to the `automation_codes_missing` note (one note, its ids once each). */
export function withDroppedRulesNote(notes: readonly AgencyCampaignTemplateNote[], rules: readonly string[]): AgencyCampaignTemplateNote[] {
  if (rules.length === 0) return [...notes];
  const at = notes.findIndex((n) => n.code === 'automation_codes_missing');
  if (at < 0) return [...notes, { code: 'automation_codes_missing', section: 'automations', rules: [...rules] }];
  const merged = [...new Set([...(notes[at]!.rules ?? []), ...rules])];
  return notes.map((n, i) => (i === at ? { ...n, rules: merged } : n));
}

export type TemplateCreateFill =
  | { ok: true; body: Record<string, unknown>; template_source: AgencyCampaignTemplateSource }
  | { ok: false; reason: 'invalid' | 'not_found' | 'archived' };

/**
 * The create body filled in from a template for the account (module note), with its
 * `template_source` set on it. `raw` is the request body as sent (its `template_id` is read here:
 * absent, the default chain; `null`, built-in only; a string, that template). A `template_id` that
 * is neither a string nor null, or the empty string, is `invalid`; one that is not a UUID or not a
 * template the account can see `not_found`; an archived one `archived`.
 */
export async function fillCreateFromTemplate(scope: TemplateAccountScope, raw: unknown): Promise<TemplateCreateFill> {
  const record = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const templateId = record['template_id'];
  if (templateId !== undefined && templateId !== null && (typeof templateId !== 'string' || templateId === '')) {
    return { ok: false, reason: 'invalid' };
  }
  if (typeof templateId === 'string' && !UUID_RE.test(templateId)) return { ok: false, reason: 'not_found' };

  const found = await resolveEffectiveTemplate(
    scope,
    typeof templateId === 'string' ? templateId.toLowerCase() : (templateId as null | undefined),
  );
  if (!found.ok) return found;
  const { wire, resolved } = found.effective;
  const sent = withoutTemplateKeys(record) as Record<string, unknown>;
  const fireable = withFireableTemplateRules(sent, storedSettingValues(filledCreateBody(sent, resolved.config), resolved.config));
  const body = fireable.body;
  const refs = { template: wire.template, based_on: wire.based_on };
  // The fill-in just made is of these very versions, so it is passed, never read again; the rules
  // the body's own outcomes cannot fire are named in its notes (MV35).
  // The fill-in's own config as the body now holds it, so the section still reads as the
  // template's (the note says what was left out), as the domain's fill-in does.
  const notes = withDroppedRulesNote(resolved.notes, fireable.dropped);
  const config = fireable.dropped.length === 0
    ? resolved.config
    : { ...resolved.config, automation_rules: body['automation_rules'] as typeof resolved.config.automation_rules };
  const template_source = (await templateSourceFor(scope, body, refs, { ...refs, resolved: { ...resolved, config, notes } }))!;
  return { ok: true, body: { ...body, template_source }, template_source };
}
