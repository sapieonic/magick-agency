/**
 * Tenant access (docs/tenant-access.md TA3, TA4): the writes a tenant whose account is on hold
 * may still make. Default-deny: every tenant-scoped request that is not a GET, HEAD or OPTIONS
 * is refused 423 (`request-gate.ts`) unless its route is in this set.
 *
 * Each key is `'<METHOD> <registered url pattern>'`, copied exactly from the route table
 * (Fastify's `request.routeOptions.url`, param names included: `:id` is not `:callId`). The test
 * (`test/unit/tenant-access/write-allow-list.test.ts`) fails on a key that is not a registered
 * route, on a GET, and on any change to the set (snapshot), and it makes every console write be
 * classified as allowed here or expected-denied there.
 *
 * Adding a route: is it a write? Then it is refused while on hold unless it is added here with
 * the TA3 reason that allows it. "Ending is allowed, starting is not": finishing a call already
 * in progress, leaving, pausing or stopping are allowed; anything that starts work, places a
 * call or changes settings is not.
 */
export const TENANT_WRITE_ALLOW_LIST: ReadonlySet<string> = new Set([
  // ── Agent session (TA3: leave, break, return, Need help, a supervisor's message) ──
  // Rehydrate only (TA48): a station reloaded or reconnected mid-call gets its live session back
  // to finish the call; the route itself refuses a new join or soft-phone session 423.
  'POST /proxy/agency/sessions',
  'POST /proxy/agency/softphone/sessions',
  // Reattach mid-call: a dropped station re-mints its token to finish the call it was on.
  'POST /proxy/agency/sessions/:id/station-token',
  // Leave the session.
  'POST /proxy/agency/sessions/:id/leave',
  // Take a break (queued behind a call in progress, or now).
  'POST /proxy/agency/sessions/:id/break',
  // Cancel a queued break.
  'POST /proxy/agency/sessions/:id/break/cancel',
  // Return from the soft phone: withdrawing a switch still queued is allowed. Ending a break that
  // has started would make the agent `available`, so the route refuses that 423 itself (TA51).
  'POST /proxy/agency/sessions/:id/softphone/return',
  // Need help: ask (communication, not work; D3 in docs/tenant-access.md §2.3).
  'POST /proxy/agency/sessions/:id/help',
  // Need help: withdraw.
  'DELETE /proxy/agency/sessions/:id/help',
  // A supervisor's message to an agent (communication, not work; D3).
  'POST /proxy/agency/sessions/:id/messages',

  // ── Dialler attempt wrap-up (TA3: finishing calls in progress) ──
  'POST /proxy/agency/attempts/:id/hangup',
  'POST /proxy/agency/attempts/:id/disposition',
  'POST /proxy/agency/attempts/:id/notes',
  'POST /proxy/agency/attempts/:id/dnc',

  // ── Soft-phone call wrap-up (TA3: finishing calls in progress) ──
  // Notes and the outcome draft on a manual call.
  'PATCH /proxy/agency/softphone/calls/:id',
  'POST /proxy/agency/softphone/calls/:id/hangup',
  'POST /proxy/agency/softphone/calls/:id/disposition',
  'POST /proxy/agency/softphone/calls/:id/dnc',

  // ── Inbound call wrap-up (TA3: finishing calls in progress, the call's campaign tag) ──
  // Notes on an inbound call.
  'PATCH /proxy/agency/inbound/calls/:id',
  'POST /proxy/agency/inbound/calls/:id/hangup',
  'POST /proxy/agency/inbound/calls/:id/disposition',
  'POST /proxy/agency/inbound/calls/:id/dnc',
  // Tag the inbound call with a campaign during wrap-up.
  'POST /proxy/agency/inbound/calls/:id/campaign',
  // Take an away ring already offered before the hold (no new inbound reaches a held tenant, TA9;
  // a web station connects the same call with no HTTP call).
  'POST /proxy/agency/inbound/calls/:id/ring/accept',

  // ── Campaigns (TA3: pause or stop; start and resume are refused, TA8) ──
  'POST /proxy/agency/campaigns/:id/pause',
  'POST /proxy/agency/campaigns/:id/stop',

  // ── Reads that are POSTs (TA3: the read-type POSTs; a body carries the query) ──
  // Customer history: one number across campaigns.
  'POST /proxy/agency/customers/search',
  // Customer history: one customer's timeline.
  'POST /proxy/agency/customers/timeline',
  // Compare agents: the read behind the tab.
  'POST /proxy/agency/compare/query',
  // Talking style coaching: the read behind the tab.
  'POST /proxy/agency/coaching/query',
  // Contact assignment: a preview of what an assignment would do, nothing written.
  'POST /proxy/agency/campaigns/:id/assignments/preview',
  // Live call listening: a supervisor listens in (read-only; the tap only receives).
  'POST /proxy/agency/live-calls/:callId/listen',

  // ── Exports (TA3: the exports; on-demand runs still complete, TA10) ──
  // Customer history export.
  'POST /proxy/agency/customers/export',
  // An on-demand report export run.
  'POST /proxy/agency/reports',
  // Retry an on-demand report export that failed.
  'POST /proxy/agency/reports/:id/retry',

  // ── Ending a person's sign-ins (docs/security.md SEC22) ──
  // An admin signs someone they manage out everywhere: it only takes access away and writes no
  // organisation data, and a departing employee's sign-in must be endable whatever the account's
  // standing. (Remove itself stays refused on hold: it changes the organisation's team.)
  'POST /users/:id/sign-out-everywhere',

  // ── A legal obligation (docs/security.md SEC115) ──
  // "Erase this number": a customer's request to have their data erased must be met whatever the
  // account's access; it starts no work and places no call, it deletes data and blocks the number.
  'POST /proxy/agency/customers/erase',

  // ── Own settings (TA3: one's own notification preferences and push-device registration) ──
  'PUT /notifications/preferences',
  // The agent app's push device: register on sign-in.
  'PUT /proxy/agency/push-devices/:deviceId',
  // The agent app's push device: ring opt-in and opt-out.
  'PATCH /proxy/agency/push-devices/:deviceId',
  // The agent app's push device: removed on sign-out.
  'DELETE /proxy/agency/push-devices/:deviceId',
]);

/**
 * The two allow-listed join routes whose handlers decide on hold themselves (TA48): the gate lets
 * them through, and the route rehydrates the agent's live session it names but refuses a new one
 * 423 (`refuseNewSessionOnHold`, `api/routes/agency/helpers.ts`). A subset of the allow-list.
 * (The return from the soft phone decides on hold too, TA51, but only for a session on a started
 * soft-phone break; for anyone else it answers as ever, so the gate test's sweep still checks it.)
 */
export const ROUTES_THAT_DECIDE_ON_HOLD: ReadonlySet<string> = new Set([
  'POST /proxy/agency/sessions',
  'POST /proxy/agency/softphone/sessions',
]);
