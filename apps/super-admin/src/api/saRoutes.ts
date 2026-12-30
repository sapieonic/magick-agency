/**
 * Every super-admin endpoint the UI calls, as `METHOD /path-template`.
 *
 * NEW (magick-agency). `__tests__/api/saRoutes.test.ts` checks it both ways:
 * each exported function in `api/super-admin.ts` must hit an entry here, and
 * each entry must be a route the server registers
 * (`apps/server/src/api/routes/super-admin*.ts`). Param names are placeholders.
 */
export const SA_ROUTES: ReadonlyArray<{ method: string; path: string }> = [
  // Sign-in in two steps, sign-out and the session's refresh (docs/security.md §3).
  { method: 'POST', path: '/super-admin/login' },
  { method: 'POST', path: '/super-admin/login/mfa/enrol' },
  { method: 'POST', path: '/super-admin/login/mfa/enrol/confirm' },
  { method: 'POST', path: '/super-admin/login/mfa/verify' },
  { method: 'POST', path: '/super-admin/logout' },
  { method: 'POST', path: '/super-admin/session/refresh' },
  { method: 'GET', path: '/super-admin/me' },
  { method: 'PUT', path: '/super-admin/change-password' },

  { method: 'GET', path: '/super-admin/tenants' },
  { method: 'POST', path: '/super-admin/tenants' },
  { method: 'GET', path: '/super-admin/tenants/:id' },
  { method: 'POST', path: '/super-admin/tenants/:id/users' },
  { method: 'PUT', path: '/super-admin/tenants/:id/memberships/:membershipId/role' },
  { method: 'DELETE', path: '/super-admin/tenants/:id/memberships/:membershipId' },
  { method: 'GET', path: '/super-admin/users' },

  // Tenant access (docs/tenant-access.md): the tenant page's Access tab.
  { method: 'GET', path: '/super-admin/tenants/:id/access' },
  { method: 'GET', path: '/super-admin/tenants/:id/access/impact' },
  { method: 'PUT', path: '/super-admin/tenants/:id/access' },
  { method: 'POST', path: '/super-admin/tenants/:id/access/restore' },

  // Dialling policy (docs/security.md SEC19): the tenant page's Dialling tab.
  { method: 'GET', path: '/super-admin/tenants/:id/dialling-policy' },
  { method: 'PUT', path: '/super-admin/tenants/:id/dialling-policy' },
  // Customer data (docs/security.md §6): the tenant page's Data tab.
  { method: 'GET', path: '/super-admin/tenants/:id/retention' },
  { method: 'PUT', path: '/super-admin/tenants/:id/retention' },
  { method: 'POST', path: '/super-admin/tenants/:id/erasures' },

  { method: 'GET', path: '/super-admin/tenants/:id/accounts' },
  { method: 'POST', path: '/super-admin/tenants/:id/accounts' },
  { method: 'GET', path: '/super-admin/tenants/:id/accounts/:accountId/concurrency' },
  { method: 'PUT', path: '/super-admin/tenants/:id/accounts/:accountId/concurrency' },
  { method: 'GET', path: '/super-admin/tenants/:id/accounts/:accountId/settings' },
  { method: 'PUT', path: '/super-admin/tenants/:id/accounts/:accountId/settings' },

  { method: 'GET', path: '/super-admin/usage' },

  { method: 'GET', path: '/super-admin/feature-flags' },
  { method: 'GET', path: '/super-admin/feature-flags/resolve' },
  { method: 'PUT', path: '/super-admin/feature-flags/:flagKey/overrides' },
  { method: 'DELETE', path: '/super-admin/feature-flags/:flagKey/overrides' },
  { method: 'POST', path: '/super-admin/feature-flags/:flagKey/overrides/bulk' },

  { method: 'GET', path: '/super-admin/admins' },
  { method: 'POST', path: '/super-admin/admins' },
  { method: 'DELETE', path: '/super-admin/admins/:id' },
  { method: 'POST', path: '/super-admin/admins/:id/reactivate' },
  { method: 'PUT', path: '/super-admin/admins/:id/password' },
  { method: 'POST', path: '/super-admin/admins/:id/mfa/reset' },

  { method: 'GET', path: '/super-admin/audit' },

  { method: 'GET', path: '/super-admin/telephony-providers' },
  { method: 'GET', path: '/super-admin/phone-numbers' },
  { method: 'POST', path: '/super-admin/phone-numbers' },
  { method: 'GET', path: '/super-admin/phone-numbers/:id' },
  { method: 'PUT', path: '/super-admin/phone-numbers/:id' },
  { method: 'DELETE', path: '/super-admin/phone-numbers/:id' },
  { method: 'POST', path: '/super-admin/phone-numbers/:id/reactivate' },
  { method: 'POST', path: '/super-admin/phone-numbers/:id/delete' },
  { method: 'POST', path: '/super-admin/phone-numbers/:id/pin' },
  { method: 'POST', path: '/super-admin/phone-numbers/:id/trunk' },
  { method: 'GET', path: '/super-admin/gossip/trunks' },
  { method: 'POST', path: '/super-admin/gossip/trunks' },
  { method: 'PUT', path: '/super-admin/gossip/trunks/:id' },
  { method: 'DELETE', path: '/super-admin/gossip/trunks/:id' },
  { method: 'POST', path: '/super-admin/gossip/trunks/sync' },
  { method: 'POST', path: '/super-admin/phone-numbers/:id/assign' },
  { method: 'DELETE', path: '/super-admin/phone-numbers/:id/assign/:tenantId' },
  { method: 'GET', path: '/super-admin/tenants/:id/phone-numbers' },

  { method: 'GET', path: '/super-admin/telephony-credential-providers' },
  { method: 'GET', path: '/super-admin/telephony-credentials' },
  { method: 'GET', path: '/super-admin/telephony-credentials/:id' },
  { method: 'POST', path: '/super-admin/telephony-credentials' },
  { method: 'PATCH', path: '/super-admin/telephony-credentials/:id' },
  { method: 'PUT', path: '/super-admin/telephony-credentials/:id/secret' },
  { method: 'PATCH', path: '/super-admin/telephony-credentials/:id/concurrency' },
  { method: 'POST', path: '/super-admin/telephony-credentials/:id/verify' },
  { method: 'POST', path: '/super-admin/telephony-credentials/:id/disable' },
  { method: 'POST', path: '/super-admin/telephony-credentials/:id/enable' },
  { method: 'POST', path: '/super-admin/telephony-credentials/:id/revoke' },
  { method: 'POST', path: '/super-admin/telephony-credentials/:id/sync-numbers' },

  { method: 'GET', path: '/super-admin/telephony-credentials/:id/inbound' },
  { method: 'POST', path: '/super-admin/telephony-credentials/:id/inbound/enable' },
  { method: 'POST', path: '/super-admin/telephony-credentials/:id/inbound/disable' },
  { method: 'POST', path: '/super-admin/telephony-credentials/:id/inbound/repoint' },
  { method: 'GET', path: '/super-admin/telephony-credentials/:id/inbound/health' },
  { method: 'GET', path: '/super-admin/phone-numbers/:id/inbound' },
  { method: 'POST', path: '/super-admin/phone-numbers/:id/inbound/link' },
  { method: 'POST', path: '/super-admin/phone-numbers/:id/inbound/unlink' },
];
