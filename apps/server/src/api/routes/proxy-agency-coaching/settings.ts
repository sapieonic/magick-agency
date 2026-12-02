/*
 * `GET /coaching/settings?timezone=`: Settings › Talking style, read-only (docs/talking-style.md §8.12,
 * TS25): the tenant's share of calls read and its daily cap, the calls taken today in the zone
 * against how many it may have taken by now (`styleCapAllowance`), and each of the account's campaigns
 * with whether it records calls and its last seven local days' conversations and scored calls. Part of
 * `proxy-agency-coaching.routes.ts`.
 */
import type { FastifyInstance } from 'fastify';
import type { AgencyCoachingSettings } from '@magick-agency/contracts/api/agency/coaching';
import { styleCapAllowance } from '@magick-agency/domain/talking-style/cap';
import { coachingSettingsQuerySchema } from '../../../agency/coaching/validate.js';
import { localDayBounds, localInstant } from '../../../agency/reports/schedule.js';
import { isRequestZone } from '../../../agency/zone.js';
import { accountOrRefuse } from '../helpers/account-scope.js';
import { parseOr400 } from '../helpers/parse-or-400.js';
import { clientGoneSignal } from '../proxy-agency-compare/shared.js';
import { COACHING_FLAGS_UNREADABLE_BODY, coachingGuards, sendCoachingRefusal, sendReadRefusal, type CoachingRouteDeps } from './shared.js';

/** "This week" on the settings page: the last seven local days, today included. */
const WEEK_DAYS = 7;

function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export async function registerCoachingSettingsRoutes(app: FastifyInstance, deps: CoachingRouteDeps): Promise<void> {
  app.get('/coaching/settings', coachingGuards(deps), async (request, reply) => {
    const gone = clientGoneSignal(reply);
    const accountId = accountOrRefuse(request.accountId, reply);
    if (!accountId) return reply;
    const parsed = parseOr400(coachingSettingsQuerySchema, request.query ?? {}, reply, 'agency');
    if (!parsed) return reply;
    const zone = parsed.data.timezone;
    if (!isRequestZone(zone) || (await deps.databaseZone(zone)) === null) return sendCoachingRefusal(reply, 'coaching_timezone_invalid');
    const tenantId = request.tenantId!;

    let flags;
    try {
      flags = await deps.tenantFlags(tenantId);
    } catch {
      request.preserveReviewedUpstreamError = true;
      return reply.code(503).send(COACHING_FLAGS_UNREADABLE_BODY);
    }
    const now = deps.now();
    const today = deps.today(zone);
    const { start, end } = localDayBounds(addDays(today, -(WEEK_DAYS - 1)), today, zone);
    try {
      const usedToday = await deps.styles.takenSince(tenantId, localInstant(zone, today));
      const campaigns = await deps.reads.settings({ tenantId, accountId, from: start, to: end }, gone);
      const body: AgencyCoachingSettings = {
        sample_percent: flags.samplePercent,
        daily_cap: flags.dailyCap,
        used_today: usedToday,
        allowed_now: styleCapAllowance(flags.dailyCap, now, zone) ?? 0,
        timezone: zone,
        campaigns: campaigns.map((c) => ({
          campaign_id: c.campaign_id,
          name: c.name,
          records_calls: c.records_calls,
          conversations_this_week: c.conversations,
          scored_this_week: c.scored,
        })),
      };
      return reply.send(body);
    } catch (err) {
      return sendReadRefusal(err, reply);
    }
  });
}
