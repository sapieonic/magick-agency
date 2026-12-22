/**
 * Tenant access (docs/tenant-access.md TA4): every registered write route that is NOT on the
 * allow-list (`src/tenant-access/write-allow-list.ts`), classified. Read by the allow-list unit
 * test (every write classified, a new one fails until it is) and the gate's integration test
 * (every expected-denied route really answers 423 for a tenant on hold).
 *
 * Keys are `'<METHOD> <exact registered pattern>'`, as the gate builds them.
 */

/**
 * Writes refused while the account is on hold (default-deny), each with why it is not TA3.
 * Listed so a reviewer can see them; the gate refuses them because they are NOT on the
 * allow-list, not because they are here.
 */
export const DENIED_EXPECTED: ReadonlyMap<string, string> = new Map([
  // ── Starting work or a call (TA6: no new call) ──
  ['POST /proxy/agency/sessions/:id/available', 'go ready: asks pacing for calls'],
  ['POST /proxy/agency/sessions/:id/force-available', 'a supervisor puts an agent back to ready: asks pacing for calls'],
  ['POST /proxy/agency/sessions/:id/redial', 'wrap-up redial: places a new call'],
  ['POST /proxy/agency/sessions/:id/softphone', 'move a session to the soft phone: to place manual calls'],
  ['POST /proxy/agency/softphone/calls', 'place a manual call'],
  ['POST /proxy/agency/my-contacts/:contactId/call', 'call one of my contacts: places a call'],
  ['POST /proxy/agency/my-contacts/retry', 'retry my contacts: queues new calls'],
  ['POST /proxy/agency/push-devices/:deviceId/test-ring', 'send a test ring to the phone: no call can be taken while on hold'],
  // ── Campaign lifecycle and setup (TA8: start and resume refused) ──
  ['POST /proxy/agency/campaigns', 'create a campaign'],
  ['PATCH /proxy/agency/campaigns/:id', 'change a campaign\'s settings'],
  ['POST /proxy/agency/campaigns/:id/start', 'start a campaign (TA8)'],
  ['POST /proxy/agency/campaigns/:id/resume', 'resume a campaign (TA8)'],
  ['POST /proxy/agency/campaigns/:id/archive', 'archive a campaign'],
  ['POST /proxy/agency/campaigns/:id/unarchive', 'restore an archived campaign'],
  ['POST /proxy/agency/campaigns/:id/retry', 'a retry campaign: creates a campaign of new calls'],
  ['POST /proxy/agency/campaigns/:id/agents', 'staff a campaign'],
  ['DELETE /proxy/agency/campaigns/:id/agents/:userId', 'unstaff an agent'],
  ['PUT /proxy/agency/campaigns/:id/agents/:userId/caller-id', 'set an agent\'s caller ID'],
  ['DELETE /proxy/agency/campaigns/:id/agents/:userId/caller-id', 'clear an agent\'s caller ID'],
  ['POST /proxy/agency/campaigns/:id/assignments', 'assign contacts to agents'],
  ['POST /proxy/agency/abandon-clips', 'upload an abandonment clip'],
  // ── Roster ingest ──
  ['POST /proxy/agency/ingest/upload', 'upload a roster file'],
  ['POST /proxy/agency/ingest/analyze', 'analyse an upload for ingest: the first step of adding customers'],
  ['POST /proxy/agency/ingest/jobs', 'create an ingest job'],
  ['POST /proxy/agency/ingest/jobs/:id/import', 'import customers into a campaign'],
  ['POST /proxy/agency/ingest/jobs/:id/cancel', 'cancel an ingest job'],
  // ── Campaign templates ──
  ['POST /proxy/agency/campaign-templates', 'create a template'],
  ['PUT /proxy/agency/campaign-templates/:id', 'change a template'],
  ['POST /proxy/agency/campaign-templates/:id/apply', 'apply a template to campaigns: writes the campaigns'],
  ['POST /proxy/agency/campaign-templates/:id/archive', 'archive a template'],
  ['POST /proxy/agency/campaign-templates/:id/restore', 'restore a template'],
  ['POST /proxy/agency/campaign-templates/:id/default', 'make a template the default'],
  ['DELETE /proxy/agency/campaign-templates/:id/default', 'clear the default template'],
  // ── Inbound setup and the Missed list (R9 in docs/tenant-access.md §2.3: supervisors cannot clear Missed while on hold) ──
  ['POST /proxy/agency/inbound/missed/:id/handled', 'mark a missed call handled (R9)'],
  ['POST /proxy/agency/inbound/missed/:id/reopen', 'reopen a missed call (R9)'],
  ['POST /proxy/agency/inbound/missed/:id/assign', 'assign a missed call (R9)'],
  ['POST /proxy/agency/inbound/missed/:id/claim', 'claim a missed call (R9)'],
  ['POST /proxy/agency/inbound/routes', 'create an inbound route'],
  ['PATCH /proxy/agency/inbound/routes/:id', 'change an inbound route'],
  ['DELETE /proxy/agency/inbound/routes/:id', 'delete an inbound route'],
  ['POST /proxy/agency/inbound/clips', 'upload an inbound clip'],
  ['DELETE /proxy/agency/inbound/clips/:id', 'delete an inbound clip'],
  // ── Analysis and coaching (TA10: no new analysis) ──
  ['POST /proxy/agency/calls/:id/retry-analysis', 'retry one call\'s summary: new analysis (TA10)'],
  ['POST /proxy/agency/calls/analysis-failures/retry', 'retry a list\'s failed summaries: new analysis (TA10)'],
  ['POST /proxy/call-analysis-profiles', 'create an analysis profile'],
  ['PUT /proxy/call-analysis-profiles/:id', 'change an analysis profile'],
  ['DELETE /proxy/call-analysis-profiles/:id', 'delete an analysis profile'],
  ['POST /proxy/agency/coaching/calls/:callId/feedback', '"Not right?" on a talking style reading: writes feedback'],
  ['POST /proxy/agency/coaching/plans', 'create a coaching plan'],
  ['PATCH /proxy/agency/coaching/plans/:id', 'change a coaching plan'],
  ['POST /proxy/agency/compare/views', 'save a Compare agents view'],
  ['PATCH /proxy/agency/compare/views/:id', 'change a saved Compare agents view'],
  ['DELETE /proxy/agency/compare/views/:id', 'delete a saved Compare agents view'],
  // ── Report subscriptions (TA10: scheduled sends skipped) ──
  ['POST /proxy/agency/report-subscriptions', 'create a report subscription'],
  ['PATCH /proxy/agency/report-subscriptions/:id', 'change a report subscription'],
  ['DELETE /proxy/agency/report-subscriptions/:id', 'delete a report subscription'],
  ['POST /proxy/agency/report-subscriptions/:id/run-now', 'send a subscription now: a scheduled send out of turn (TA10)'],
  // ── Integrations (TA10: no automation runs) ──
  ['POST /proxy/agency/integrations/magickvoice', 'link MagickVoice'],
  ['DELETE /proxy/agency/integrations/magickvoice', 'unlink MagickVoice'],
  ['POST /proxy/agency/integrations/magickvoice/rotate', 'rotate the MagickVoice key'],
  ['POST /proxy/agency/integrations/magickvoice/verify', 're-check the MagickVoice key: writes the result on the link'],
  ['PUT /proxy/agency/integrations/magickvoice/signing-secret', 'set the events signing secret'],
  ['DELETE /proxy/agency/integrations/magickvoice/signing-secret', 'clear the events signing secret'],
  // ── Settings ──
  ['PUT /proxy/agency/call-settings', 'change the account\'s call settings'],
  ['PUT /proxy/agency/call-settings/calling-window', 'change the account\'s calling hours for calls with no campaign (SEC19c)'],
  ['PUT /proxy/agency/softphone/settings', 'change the soft phone\'s settings'],
  // ── DNC page (the DNC of a call in progress is allowed through its wrap-up route) ──
  ['POST /dnc', 'add numbers to the DNC list from the DNC page'],
  ['DELETE /dnc/:id', 'remove a number from the DNC list'],
  // ── People and accounts ──
  ['POST /users/invite', 'invite a user'],
  ['POST /invites/resend', 'resend an invitation'],
  ['PUT /users/:id/role', 'change a member\'s role'],
  ['DELETE /users/:id/membership', 'remove a member'],
  ['POST /users/:id/resume', 'turn a member\'s paused access back on'],
  ['POST /accounts', 'create an account'],
  // AN14: which accounts use a number is administration, frozen on hold like the rest of it.
  ['PUT /phone-numbers/organisation/:assignmentId/accounts', 'change which accounts use a number'],
  // AX12: refused on hold like Change role and Remove; a super admin's member tools are the
  // way to change someone's access while an organisation is read-only.
  ['PUT /accounts/:id', 'rename an account'],
  ['PUT /users/:id/access', 'change a member\'s account access'],
]);

/**
 * Writes that never run `tenantContextMiddleware`, so the request gate never sees them. Each
 * says what covers it instead. Besides these, every `/super-admin/*` route (super-admin JWT, no
 * tenant context, no impersonation) and every carrier or vendor webhook (`/api/v1/webhooks/*`,
 * `/webhooks/*`: signed, no session) is not tenant-scoped ({@link isNotTenantScoped}).
 */
export const NOT_TENANT_SCOPED: ReadonlyMap<string, string> = new Map([
  ['POST /auth/session', 'sign in (TA3); answers `access` (TA14)'],
  ['POST /auth/sign-out-everywhere', 'the person ends their own sign-ins (SEC22): theirs in every organisation, no organisation data'],
  ['POST /invites/:token/claim', 'refused 423 by its own check off the invite\'s tenant (TA17)'],
  ['POST /client-config/uplink-probe', 'the mobile pre-flight upload probe: a body sink, writes nothing'],
  ['POST /proxy/agency/inbound/calls/:id/ring/answering', 'native ring Answer, token only: no ring reaches a held tenant (TA9)'],
  ['POST /proxy/agency/inbound/calls/:id/ring/decline', 'native ring Decline, token only: no ring reaches a held tenant (TA9)'],
]);

const NOT_TENANT_SCOPED_PREFIXES = ['/super-admin/', '/api/v1/webhooks/', '/webhooks/'];

/** Whether a route never runs the tenant context (so never the gate). */
export function isNotTenantScoped(key: string): boolean {
  if (NOT_TENANT_SCOPED.has(key)) return true;
  const path = key.slice(key.indexOf(' ') + 1);
  return NOT_TENANT_SCOPED_PREFIXES.some((p) => path.startsWith(p));
}
