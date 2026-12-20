/**
 * Inbound on a tenant's Twilio credential, the operator side (docs/twilio.md §2.10, TW19–TW22;
 * docs/inbound.md §8.1, §8.2), end to end: the real app's super-admin routes (a signed super-admin
 * JWT), the carrier-neutral inbound service and Twilio's inbound client from the registry, the
 * credential service opening the secret with a real sealer, the Twilio adapter on its fixed host
 * reaching the mock carrier through `setTwilioTransportForTests`, real Postgres.
 *
 * Covers: Enable / Health / Re-point / Disable of the TwiML App; Link / Unlink of a number (its
 * previous App kept and restored, by its own id after a lookup by E.164); the fallback URL from
 * env (TW22); a number of the service's own Twilio account, which is never inbound (TW21); a
 * linked number on a SIP trunk, taken off one, or moved to another App in the console: named by
 * health, left on its trunk or put back on ours by Re-point (TW33).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  Object.assign(process.env, {
    FF_AGENCY_DIALER: 'true',
    TWILIO_WEBHOOK_BASE_URL: 'https://agency.test/api/v1/webhooks/twilio',
    VOICELINK_WEBHOOK_BASE_URL: 'https://agency.test/api/v1/webhooks/voicelink',
    TWILIO_REQUEST_TIMEOUT_MS: '3000',
    LOG_LEVEL: 'warn',
    SUPER_ADMIN_JWT_SECRET: 'twilio-inbound-admin-test-secret-0123',
  });
});

import { signTestSuperAdminToken } from '../../helpers/super-admin-token.js';
import { telephonyCredentialRepository } from '@magick-agency/db/repositories/telephony-credential.repository';
import { getTestPool } from '../../../../../packages/db/test/helpers/test-db.js';
import { trackSuperAdminAuditWrites } from '../../helpers/drain-super-admin-audit.js';
import { hashInboundToken } from '../../../src/telephony/inbound/inbound-token.js';
import { splitInboundToken } from '../../../src/telephony/inbound/inbound-urls.js';
import type { MockTwilioApplication } from '../../mocks/twilio/index.js';
import {
  ADMIN, BASE, SERVICE_NUMBER, TENANT, TWILIO_NUMBER,
  closeTwilioInboundDb, initTwilioInboundDb, startTwilioInboundRig, type TwilioInboundRig,
} from './twilio-inbound-rig.js';

const audit = trackSuperAdminAuditWrites();
let rig: TwilioInboundRig;
let auth: { authorization: string };
let theirApp: MockTwilioApplication;
const TRUNK = `TK${'5e'.repeat(16)}`;

async function auditRows(action: string): Promise<Array<{ resource_id: string; details: Record<string, unknown> }>> {
  await audit.drain();
  const { rows } = await getTestPool().query<{ resource_id: string; details: Record<string, unknown> }>(
    'SELECT resource_id, details FROM super_admin_audit_log WHERE action = $1 ORDER BY created_at', [action]);
  return rows;
}

const post = (url: string) => rig.app.inject({ method: 'POST', url: `/super-admin${url}`, headers: auth });
const get = (url: string) => rig.app.inject({ method: 'GET', url: `/super-admin${url}`, headers: auth });
const enable = () => post(`/telephony-credentials/${rig.credentialId}/inbound/enable`);
const link = (id = rig.numberId) => post(`/phone-numbers/${id}/inbound/link`);
const unlink = (id = rig.numberId) => post(`/phone-numbers/${id}/inbound/unlink`);
const ourApp = () => [...rig.tenantAccount.applications.values()].find((a) => a.friendlyName === `inbound-${rig.credentialId}`);
const numberApp = () => rig.carrier.number(TWILIO_NUMBER, rig.tenantAccount.sid)!.voiceApplicationSid;

/**
 * The credential's row read `FOR SHARE`, as an outbound dial leg's call row insert reads it
 * (`agencyCallRepository.create`); refused (55P03) when a lock is held on it for `waitMs`.
 */
async function readCredentialForShare(waitMs = 500): Promise<void> {
  const client = await getTestPool().connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL lock_timeout = '${waitMs}ms'`);
    await client.query('SELECT id FROM telephony_credentials WHERE id = $1::uuid FOR SHARE', [rig.credentialId]);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** Waits until the mock has received `count` requests on `route` (the one in flight included). */
async function untilRequested(route: Parameters<TwilioInboundRig['carrier']['requestsTo']>[0], count: number): Promise<void> {
  for (let i = 0; i < 300 && rig.carrier.requestsTo(route).length < count; i++) await new Promise((r) => setTimeout(r, 10));
  expect(rig.carrier.requestsTo(route)).toHaveLength(count);
}

async function numberRow() {
  const { rows } = await getTestPool().query<{ inbound_linked_at: Date | null; inbound_previous_app_id: string | null }>(
    'SELECT inbound_linked_at, inbound_previous_app_id FROM phone_numbers WHERE id = $1', [rig.numberId]);
  return rows[0]!;
}

describe('inbound on a Twilio credential, operator side (integration, mock Twilio)', () => {
  beforeAll(() => initTwilioInboundDb());

  beforeEach(async () => {
    await audit.drain();
    rig = await startTwilioInboundRig({ bootstraps: false });
    auth = { authorization: `Bearer ${signTestSuperAdminToken({ sub: ADMIN, email: 'twilio-inbound@example.com' }, process.env['SUPER_ADMIN_JWT_SECRET']!)}` };
    // The tenant's number already answers on a TwiML App of theirs (an IVR): Link keeps it, Unlink restores it.
    theirApp = rig.carrier.addApplication(rig.tenantAccount.sid, { friendlyName: 'Their IVR', voiceUrl: 'https://ivr.example.net/answer' });
    rig.carrier.number(TWILIO_NUMBER, rig.tenantAccount.sid)!.voiceApplicationSid = theirApp.sid;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    expect(rig.carrier.offHost).toEqual([]);
    await rig.stop();
  });

  afterAll(async () => {
    await audit.drain();
    audit.restore();
    await closeTwilioInboundDb();
  });

  describe('the TwiML App', () => {
    it('Enable creates one TwiML App on the tenant`s account with our URLs and the token; stores the URLs without it and only the token`s hash', async () => {
      const res = await enable();
      expect(res.statusCode, res.body).toBe(200);
      const app = ourApp()!;
      expect(rig.tenantAccount.applications.size).toBe(2);
      expect(res.json().inbound).toMatchObject({ enabled: true, app_id: app.sid, linked_numbers: 0 });
      expect(res.json().webhook_base_configured).toBe(true);
      const answer = splitInboundToken(app.voiceUrl)!;
      expect(answer.stored).toBe(`${BASE}/inbound-answer/${rig.credentialId}`);
      expect(splitInboundToken(app.statusCallback)!.stored).toBe(`${BASE}/inbound-status/${rig.credentialId}`);
      expect(splitInboundToken(app.statusCallback)!.token).toBe(answer.token);
      // Its status callback asks Twilio to retry a 5xx (connection overrides, TW31); never stored.
      expect(app.statusCallback).toBe(`${BASE}/inbound-status/${rig.credentialId}?token=${answer.token}#rc=2&rp=ct,5xx`);
      // With no TWILIO_INBOUND_FALLBACK_URL, the fallback is our own fixed route (TW22).
      expect(app).toMatchObject({ voiceMethod: 'POST', statusCallbackMethod: 'POST', voiceFallbackUrl: `${BASE}/inbound-fallback`, voiceFallbackMethod: 'POST' });
      // Nothing on the service's own account (TW21).
      expect(rig.serviceAccount.applications.size).toBe(0);
      expect(rig.carrier.requests.every((r) => r.accountSid === rig.tenantAccount.sid)).toBe(true);

      const stored = await telephonyCredentialRepository.findInbound(rig.credentialId);
      expect(stored).toMatchObject({ app_id: app.sid, answer_url: answer.stored, hangup_url: `${BASE}/inbound-status/${rig.credentialId}`, fallback_answer_url: `${BASE}/inbound-fallback` });
      expect(await telephonyCredentialRepository.inboundTokenMatches(rig.credentialId, hashInboundToken(answer.token!))).toBe(true);
      const dump = JSON.stringify((await getTestPool().query('SELECT * FROM telephony_credentials WHERE id = $1', [rig.credentialId])).rows);
      expect(dump).not.toContain(answer.token);
      expect(res.body).not.toContain(answer.token);
      const rows = await auditRows('telephony_credential.inbound_enabled');
      expect(rows).toEqual([{ resource_id: rig.credentialId, details: expect.objectContaining({ app_id: app.sid, tenant_id: TENANT, adopted_existing_application: false }) }]);
      expect(JSON.stringify(rows)).not.toContain(answer.token);

      const again = await enable();
      expect(again.statusCode).toBe(409);
      expect(again.json().error).toBe('inbound_enabled');
      expect(rig.carrier.requestsTo('create_application')).toHaveLength(1);
    });

    it('an App made before the status callback`s retry overrides is healthy as it is; a Re-point adds them', async () => {
      await enable();
      const app = ourApp()!;
      app.statusCallback = app.statusCallback.split('#')[0]!;
      const health = async () => (await get(`/telephony-credentials/${rig.credentialId}/inbound/health`)).json().health;
      expect(await health()).toMatchObject({ health: 'ok', mismatched: [] });
      const res = await post(`/telephony-credentials/${rig.credentialId}/inbound/repoint`);
      expect(res.statusCode, res.body).toBe(200);
      expect(ourApp()!.sid).toBe(app.sid);
      expect(ourApp()!.statusCallback).toMatch(/\?token=[^#]+#rc=2&rp=ct,5xx$/);
      expect(await health()).toMatchObject({ health: 'ok', mismatched: [] });
    });

    it('Enable with TWILIO_INBOUND_FALLBACK_URL set gives the App that fallback instead (TW22)', async () => {
      const { config } = await import('../../../src/config/index.js');
      const saved = config.telephony.twilio!.inboundFallbackUrl;
      config.telephony.twilio!.inboundFallbackUrl = 'https://static.example.com/twilio/inbound-fallback.xml';
      try {
        expect((await enable()).statusCode).toBe(200);
        expect(ourApp()!.voiceFallbackUrl).toBe('https://static.example.com/twilio/inbound-fallback.xml');
        const health = (await get(`/telephony-credentials/${rig.credentialId}/inbound/health`)).json().health;
        expect(health).toMatchObject({ health: 'ok', mismatched: [] });
      } finally {
        config.telephony.twilio!.inboundFallbackUrl = saved;
      }
    });

    it('Health: ok, then url_mismatch naming the URL changed in Twilio`s console, unreachable, and app_missing', async () => {
      await enable();
      const health = async () => (await get(`/telephony-credentials/${rig.credentialId}/inbound/health`)).json().health;
      expect(await health()).toMatchObject({ health: 'ok', mismatched: [], stored_urls_current: true });

      const app = ourApp()!;
      const original = app.voiceUrl;
      app.voiceUrl = 'https://someone-else.example.com/answer';
      app.voiceFallbackMethod = 'GET';
      expect(await health()).toMatchObject({ health: 'url_mismatch', mismatched: ['answer_url', 'fallback_answer_url'] });
      app.voiceUrl = `${splitInboundToken(original)!.stored}?token=forged`;
      app.voiceFallbackMethod = 'POST';
      expect(await health()).toMatchObject({ health: 'url_mismatch', mismatched: ['answer_url'] });

      rig.carrier.injectFault('get_application', { kind: 'status', status: 503 });
      expect(await health()).toMatchObject({ health: 'unreachable' });

      rig.tenantAccount.applications.delete(app.sid);
      expect(await health()).toMatchObject({ health: 'app_missing', mismatched: [] });
    });

    it('Re-point gives the App a new token and keeps the old one for its grace; a deleted App is made again and the linked number moved onto it', async () => {
      await enable();
      expect((await link()).statusCode).toBe(200);
      const first = ourApp()!;
      const oldToken = splitInboundToken(first.voiceUrl)!.token!;
      const res = await post(`/telephony-credentials/${rig.credentialId}/inbound/repoint`);
      expect(res.statusCode, res.body).toBe(200);
      const newToken = splitInboundToken(ourApp()!.voiceUrl)!.token!;
      expect(newToken).not.toBe(oldToken);
      expect(splitInboundToken(ourApp()!.statusCallback)!.token).toBe(newToken);
      expect(await telephonyCredentialRepository.inboundTokenMatches(rig.credentialId, hashInboundToken(newToken))).toBe(true);
      expect(await telephonyCredentialRepository.inboundTokenMatches(rig.credentialId, hashInboundToken(oldToken))).toBe(true);

      // Deleted in Twilio's console (which leaves its numbers on no App): made again, the number moved.
      rig.tenantAccount.applications.delete(first.sid);
      rig.carrier.number(TWILIO_NUMBER, rig.tenantAccount.sid)!.voiceApplicationSid = null;
      const again = await post(`/telephony-credentials/${rig.credentialId}/inbound/repoint`);
      expect(again.statusCode, again.body).toBe(200);
      const second = ourApp()!;
      expect(second.sid).not.toBe(first.sid);
      expect(again.json().inbound.app_id).toBe(second.sid);
      expect(numberApp()).toBe(second.sid);
      expect(await numberRow()).toMatchObject({ inbound_previous_app_id: theirApp.sid });
      const rows = await auditRows('telephony_credential.inbound_repointed');
      expect(rows[1]!.details).toMatchObject({ app_id: second.sid, replaced_app_id: first.sid, moved_numbers: [TWILIO_NUMBER] });
    });

    it('Disable is refused while a number is linked, then deletes the App and forgets it; revoke is refused until then', async () => {
      await enable();
      await link();
      const refused = await post(`/telephony-credentials/${rig.credentialId}/inbound/disable`);
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error).toBe('inbound_numbers_linked');
      expect((await post(`/telephony-credentials/${rig.credentialId}/revoke`)).json()).toMatchObject({ error: 'inbound_enabled' });

      await unlink();
      const appId = ourApp()!.sid;
      const off = await post(`/telephony-credentials/${rig.credentialId}/inbound/disable`);
      expect(off.statusCode).toBe(200);
      expect(off.json().inbound).toMatchObject({ enabled: false, app_id: null });
      expect(rig.tenantAccount.applications.has(appId)).toBe(false);
      expect((await auditRows('telephony_credential.inbound_disabled'))[0]!.details).toMatchObject({ app_id: appId, application_deleted: true });
      expect((await post(`/telephony-credentials/${rig.credentialId}/revoke`)).statusCode).toBe(200);
    });

    it('Disable that Twilio cannot answer changes nothing; one Twilio has already lost is done', async () => {
      await enable();
      rig.carrier.injectFault('delete_application', { kind: 'status', status: 503 });
      expect((await post(`/telephony-credentials/${rig.credentialId}/inbound/disable`)).statusCode).toBe(502);
      expect((await telephonyCredentialRepository.findInbound(rig.credentialId))!.app_id).toBe(ourApp()!.sid);
      rig.tenantAccount.applications.delete(ourApp()!.sid);
      expect((await post(`/telephony-credentials/${rig.credentialId}/inbound/disable`)).statusCode).toBe(200);
      expect((await auditRows('telephony_credential.inbound_disabled'))[0]!.details).toMatchObject({ application_already_gone: true });
    });

    it('an active credential whose token Twilio refuses cannot forget its App (422 carrier_rejected)', async () => {
      await enable();
      rig.carrier.rotateAuthToken('ab'.repeat(16), rig.tenantAccount.sid);
      const off = await post(`/telephony-credentials/${rig.credentialId}/inbound/disable`);
      expect(off.statusCode).toBe(422);
      expect(off.json().error).toBe('carrier_rejected');
      expect((await telephonyCredentialRepository.findInbound(rig.credentialId))!.app_id).not.toBeNull();
    });

    it('Enable without a public callback base is refused (503 inbound_unconfigured, naming TWILIO_WEBHOOK_BASE_URL) before anything reaches Twilio', async () => {
      const { config } = await import('../../../src/config/index.js');
      const saved = config.telephony.twilio!.webhookBaseUrl;
      config.telephony.twilio!.webhookBaseUrl = '';
      try {
        const res = await enable();
        expect(res.statusCode).toBe(503);
        expect(res.json().error).toBe('inbound_unconfigured');
        expect(res.json().message).toContain('TWILIO_WEBHOOK_BASE_URL');
        expect(rig.carrier.requestsTo('create_application')).toHaveLength(0);
      } finally {
        config.telephony.twilio!.webhookBaseUrl = saved;
      }
    });

    it('a failed write after Twilio created the App deletes it on the spot; the retry makes one', async () => {
      vi.spyOn(telephonyCredentialRepository, 'enableInbound').mockRejectedValueOnce(new Error('database went away'));
      expect((await enable()).statusCode).toBe(500);
      expect(ourApp()).toBeUndefined();
      expect((await enable()).statusCode).toBe(200);
      expect([...rig.tenantAccount.applications.values()].filter((a) => a.friendlyName === `inbound-${rig.credentialId}`)).toHaveLength(1);
    });

    it('…and when that delete failed too, the retry finds the orphan by name and adopts it', async () => {
      vi.spyOn(telephonyCredentialRepository, 'enableInbound').mockRejectedValueOnce(new Error('database went away'));
      rig.carrier.injectFault('delete_application', { kind: 'status', status: 503 });
      expect((await enable()).statusCode).toBe(500);
      const orphan = ourApp()!;
      const res = await enable();
      expect(res.statusCode).toBe(200);
      expect(res.json().inbound.app_id).toBe(orphan.sid);
      expect(rig.carrier.requestsTo('create_application')).toHaveLength(1);
      expect(rig.carrier.requestsTo('list_applications')[0]!.query).toContain(`FriendlyName=inbound-${rig.credentialId}`);
      const token = splitInboundToken(ourApp()!.voiceUrl)!.token!;
      expect(await telephonyCredentialRepository.inboundTokenMatches(rig.credentialId, hashInboundToken(token))).toBe(true);
    });
  });

  describe('numbers', () => {
    it('Link keeps the number`s previous App and points it at ours (by its own id); Unlink restores it', async () => {
      const early = await link();
      expect(early.statusCode).toBe(409);
      expect(early.json().error).toBe('phone_number_not_linkable');

      await enable();
      const appId = ourApp()!.sid;
      const linked = await link();
      expect(linked.statusCode, linked.body).toBe(200);
      expect(linked.json()).toMatchObject({ link: { linked: true, previous_app_id: theirApp.sid }, link_blocker: null });
      expect(numberApp()).toBe(appId);
      const pnSid = rig.carrier.number(TWILIO_NUMBER, rig.tenantAccount.sid)!.sid;
      expect(rig.carrier.requestsTo('update_number').map((r) => [r.id, r.body['VoiceApplicationSid']])).toEqual([[pnSid, appId]]);
      // Its own VoiceUrl is never touched.
      expect(rig.carrier.requestsTo('update_number').every((r) => !('VoiceUrl' in r.body))).toBe(true);
      expect((await auditRows('phone_number.inbound_linked'))[0]!.details).toMatchObject({ phone_number: TWILIO_NUMBER, app_id: appId, previous_app_id: theirApp.sid });

      const off = await unlink();
      expect(off.statusCode).toBe(200);
      expect(numberApp()).toBe(theirApp.sid);
      expect(await numberRow()).toMatchObject({ inbound_linked_at: null, inbound_previous_app_id: null });
      expect((await auditRows('phone_number.inbound_unlinked'))[0]!.details).toMatchObject({ cause: 'unlinked', carrier: 'restored', previous_app_id: theirApp.sid });
    });

    it('a number on no App before is left on none by Unlink (its own VoiceUrl back in force)', async () => {
      rig.carrier.number(TWILIO_NUMBER, rig.tenantAccount.sid)!.voiceApplicationSid = null;
      await enable();
      expect((await link()).json().link).toMatchObject({ linked: true, previous_app_id: null });
      expect((await unlink()).statusCode).toBe(200);
      expect(numberApp()).toBeNull();
      expect(rig.carrier.requestsTo('update_number').at(-1)!.body['VoiceApplicationSid']).toBe('');
    });

    it('Link that Twilio refuses links nothing; Unlink that Twilio cannot answer unlinks nothing', async () => {
      await enable();
      rig.carrier.injectFault('update_number', { kind: 'status', status: 503 });
      expect((await link()).statusCode).toBe(502);
      expect((await numberRow()).inbound_linked_at).toBeNull();
      expect(numberApp()).toBe(theirApp.sid);

      expect((await link()).statusCode).toBe(200);
      rig.carrier.injectFault('update_number', { kind: 'reset' });
      expect((await unlink()).statusCode).toBe(502);
      expect((await numberRow()).inbound_linked_at).not.toBeNull();
      expect(numberApp()).toBe(ourApp()!.sid);
    });

    it('a number attached to a SIP trunk is refused at Link (TW33): setting its App would take it off the trunk; health names one put on a trunk after its link', async () => {
      await enable();
      const n = rig.carrier.number(TWILIO_NUMBER, rig.tenantAccount.sid)!;
      n.trunkSid = TRUNK;
      const res = await link();
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ error: 'phone_number_not_linkable', message: expect.stringMatching(/SIP trunk in Twilio/) });
      expect((await numberRow()).inbound_linked_at).toBeNull();
      expect(rig.carrier.requestsTo('update_number')).toEqual([]);
      expect(numberApp()).toBe(theirApp.sid);

      // Off the trunk it links; put back on one afterwards, the health check names it.
      n.trunkSid = null;
      expect((await link()).statusCode).toBe(200);
      const health = async () => (await get(`/telephony-credentials/${rig.credentialId}/inbound/health`)).json().health;
      expect(await health()).toMatchObject({ health: 'ok', numbers_on_trunk: [] });
      rig.carrier.attachNumberToTrunk(TWILIO_NUMBER, TRUNK, rig.tenantAccount.sid);
      expect(await health()).toMatchObject({ health: 'ok', numbers_on_trunk: [TWILIO_NUMBER] });
    });

    describe('a linked number the tenant then attached to a SIP trunk is never taken off it (TW33)', () => {
      const onTrunk = () => rig.carrier.number(TWILIO_NUMBER, rig.tenantAccount.sid)!.trunkSid;

      beforeEach(async () => {
        await enable();
        expect((await link()).statusCode).toBe(200);
        // In Twilio's console: attaching the trunk clears the number's App.
        rig.carrier.attachNumberToTrunk(TWILIO_NUMBER, TRUNK, rig.tenantAccount.sid);
      });

      it('Re-point of a deleted App is refused before anything is written, naming the number; the number stays on its trunk', async () => {
        const first = ourApp()!;
        rig.tenantAccount.applications.delete(first.sid);
        const appsBefore = rig.tenantAccount.applications.size;
        const res = await post(`/telephony-credentials/${rig.credentialId}/inbound/repoint`);
        expect(res.statusCode, res.body).toBe(409);
        expect(res.json()).toMatchObject({
          error: 'phone_number_not_linkable',
          message: expect.stringMatching(new RegExp(`^\\${TWILIO_NUMBER} is linked to inbound but attached to a SIP trunk in Twilio now\\. .*Nothing was changed\\.`)),
        });
        expect(onTrunk()).toBe(TRUNK);
        expect(rig.tenantAccount.applications.size).toBe(appsBefore);
        expect(rig.carrier.requestsTo('update_number')).toHaveLength(1); // Link's only
        expect((await telephonyCredentialRepository.findInbound(rig.credentialId))!.app_id).toBe(first.sid);
        expect(await auditRows('telephony_credential.inbound_repointed')).toEqual([]);

        // Unlinked (it stays on its trunk), the Re-point makes the App again.
        expect((await unlink()).statusCode).toBe(200);
        const again = await post(`/telephony-credentials/${rig.credentialId}/inbound/repoint`);
        expect(again.statusCode, again.body).toBe(200);
        expect(ourApp()!.sid).not.toBe(first.sid);
        expect(onTrunk()).toBe(TRUNK);
      });

      it('Re-point of an App still there writes no number: the number stays on its trunk (health and the answer name it)', async () => {
        expect((await get(`/telephony-credentials/${rig.credentialId}/inbound/health`)).json().health)
          .toMatchObject({ numbers_on_trunk: [TWILIO_NUMBER], numbers_off_app: [] });
        const res = await post(`/telephony-credentials/${rig.credentialId}/inbound/repoint`);
        expect(res.statusCode, res.body).toBe(200);
        expect(res.json().repoint).toEqual({ recreated: false, numbers_restored: [], numbers_on_trunk: [TWILIO_NUMBER], numbers_not_checked: [] });
        expect(onTrunk()).toBe(TRUNK);
        expect(rig.carrier.requestsTo('update_number')).toHaveLength(1);
        expect((await auditRows('telephony_credential.inbound_repointed'))[0]!.details).toMatchObject({ restored_numbers: [], numbers_left_on_trunk: [TWILIO_NUMBER] });
      });

      it('taken off the trunk, it is on no App: health names it off the app, and Re-point puts it back on ours (audited)', async () => {
        rig.carrier.detachNumberFromTrunk(TWILIO_NUMBER, rig.tenantAccount.sid);
        expect(numberApp()).toBeNull();
        const health = async () => (await get(`/telephony-credentials/${rig.credentialId}/inbound/health`)).json().health;
        expect(await health()).toMatchObject({ health: 'ok', numbers_on_trunk: [], numbers_off_app: [TWILIO_NUMBER] });

        const res = await post(`/telephony-credentials/${rig.credentialId}/inbound/repoint`);
        expect(res.statusCode, res.body).toBe(200);
        expect(res.json().repoint).toEqual({ recreated: false, numbers_restored: [TWILIO_NUMBER], numbers_on_trunk: [], numbers_not_checked: [] });
        expect(numberApp()).toBe(ourApp()!.sid);
        expect(onTrunk()).toBeNull();
        // The link still keeps the App it was on before it was linked: Unlink restores that one.
        expect(await numberRow()).toMatchObject({ inbound_previous_app_id: theirApp.sid });
        expect((await auditRows('telephony_credential.inbound_repointed'))[0]!.details).toMatchObject({
          app_id: ourApp()!.sid, restored_numbers: [TWILIO_NUMBER], numbers_left_on_trunk: [], numbers_not_checked: [],
        });
        expect(await health()).toMatchObject({ health: 'ok', numbers_on_trunk: [], numbers_off_app: [] });
      });

      it('Unlink releases the link and leaves the number on its trunk: its previous App is not restored (skipped_on_trunk, audited)', async () => {
        const res = await unlink();
        expect(res.statusCode, res.body).toBe(200);
        expect(res.json().link).toMatchObject({ linked: false });
        expect(onTrunk()).toBe(TRUNK);
        expect(numberApp()).toBeNull();
        expect(rig.carrier.requestsTo('update_number')).toHaveLength(1); // Link's only
        expect(await numberRow()).toMatchObject({ inbound_linked_at: null, inbound_previous_app_id: null });
        expect((await auditRows('phone_number.inbound_unlinked'))[0]!.details).toMatchObject({
          cause: 'unlinked', carrier: 'skipped_on_trunk', previous_app_id: theirApp.sid,
        });
      });
    });

    it('a linked number the tenant moved to another App in Twilio`s console: health names it, Re-point puts it back; a Twilio failure on it does not fail the Re-point', async () => {
      await enable();
      expect((await link()).statusCode).toBe(200);
      rig.carrier.pointNumberAt(TWILIO_NUMBER, theirApp.sid, rig.tenantAccount.sid);
      const health = async () => (await get(`/telephony-credentials/${rig.credentialId}/inbound/health`)).json().health;
      expect(await health()).toMatchObject({ health: 'ok', numbers_on_trunk: [], numbers_off_app: [TWILIO_NUMBER] });

      // Twilio refuses the number's write: the App still gets its new token, the number is named not checked.
      rig.carrier.injectFault('update_number', { kind: 'status', status: 503 });
      const failed = await post(`/telephony-credentials/${rig.credentialId}/inbound/repoint`);
      expect(failed.statusCode, failed.body).toBe(200);
      expect(failed.json().repoint).toMatchObject({ numbers_restored: [], numbers_not_checked: [TWILIO_NUMBER] });
      const token = splitInboundToken(ourApp()!.voiceUrl)!.token!;
      expect(await telephonyCredentialRepository.inboundTokenMatches(rig.credentialId, hashInboundToken(token))).toBe(true);
      expect(numberApp()).toBe(theirApp.sid);
      // The failure came after the commit: the Re-point stands, and its audit row names the number.
      expect((await auditRows('telephony_credential.inbound_repointed'))[0]!.details).toMatchObject({
        app_id: ourApp()!.sid, restored_numbers: [], numbers_not_checked: [TWILIO_NUMBER],
      });

      // The previous token is in its grace and no call is live: the next Re-point puts it back.
      const res = await post(`/telephony-credentials/${rig.credentialId}/inbound/repoint`);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().repoint).toMatchObject({ numbers_restored: [TWILIO_NUMBER], numbers_not_checked: [] });
      expect(numberApp()).toBe(ourApp()!.sid);
      expect(await health()).toMatchObject({ numbers_off_app: [] });
    });

    describe('what Re-point holds the credential`s row across (a dial leg reads it FOR SHARE)', () => {
      const repointInFlight = () => {
        const state = { settled: false };
        const res = Promise.resolve(post(`/telephony-credentials/${rig.credentialId}/inbound/repoint`)).finally(() => { state.settled = true; });
        return { res, state };
      };

      beforeEach(async () => {
        await enable();
        expect((await link()).statusCode).toBe(200);
      });

      it('with its App still there, only the App`s update: the walk over the linked numbers runs after the commit, holding nothing', async () => {
        rig.carrier.pointNumberAt(TWILIO_NUMBER, theirApp.sid, rig.tenantAccount.sid);
        const lookups = rig.carrier.requestsTo('list_numbers').length;
        // The walk's first request, the number's lookup by E.164, waits on Twilio.
        rig.carrier.injectFault('list_numbers', { kind: 'latency', ms: 1500 });
        const repoint = repointInFlight();
        await untilRequested('list_numbers', lookups + 1);
        // The new token is committed already, and the row is free.
        const token = splitInboundToken(ourApp()!.voiceUrl)!.token!;
        expect(await telephonyCredentialRepository.inboundTokenMatches(rig.credentialId, hashInboundToken(token))).toBe(true);
        await readCredentialForShare();
        expect(repoint.state.settled).toBe(false);

        const res = await repoint.res;
        expect(res.statusCode, res.body).toBe(200);
        expect(res.json().repoint).toEqual({ recreated: false, numbers_restored: [TWILIO_NUMBER], numbers_on_trunk: [], numbers_not_checked: [] });
        expect(numberApp()).toBe(ourApp()!.sid);
      });

      it('with its App deleted, the linked numbers` trunks are read before the lock is taken again; nothing is made until then', async () => {
        const first = ourApp()!;
        rig.tenantAccount.applications.delete(first.sid);
        const lookups = rig.carrier.requestsTo('list_numbers').length;
        // The trunk check's lookup waits on Twilio.
        rig.carrier.injectFault('list_numbers', { kind: 'latency', ms: 1500 });
        const repoint = repointInFlight();
        await untilRequested('list_numbers', lookups + 1);
        await readCredentialForShare();
        expect(repoint.state.settled).toBe(false);
        expect(rig.carrier.requestsTo('create_application')).toHaveLength(1); // Enable's only

        const res = await repoint.res;
        expect(res.statusCode, res.body).toBe(200);
        expect(res.json().repoint).toEqual({ recreated: true, numbers_restored: [TWILIO_NUMBER], numbers_on_trunk: [], numbers_not_checked: [] });
        expect(ourApp()!.sid).not.toBe(first.sid);
        expect(numberApp()).toBe(ourApp()!.sid);
        expect((await auditRows('telephony_credential.inbound_repointed'))[0]!.details).toMatchObject({
          app_id: ourApp()!.sid, replaced_app_id: first.sid, moved_numbers: [TWILIO_NUMBER],
        });
      });
    });

    it('a number Twilio no longer lists on the account is refused (carrier_number_missing), nothing linked', async () => {
      await enable();
      rig.tenantAccount.numbers = rig.tenantAccount.numbers.filter((n) => n.phoneNumber !== TWILIO_NUMBER);
      const res = await link();
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toBe('carrier_number_missing');
      expect((await numberRow()).inbound_linked_at).toBeNull();
    });
  });

  describe('the service`s own Twilio account (TW21)', () => {
    it('a number of the service`s account is never linkable (409, not_synced) and nothing reaches Twilio', async () => {
      await enable();
      const before = rig.carrier.requests.length;
      const state = await get(`/phone-numbers/${rig.serviceNumberId}/inbound`);
      expect(state.statusCode).toBe(200);
      expect(state.json()).toMatchObject({ link: { linked: false }, link_blocker: 'not_synced' });
      const res = await link(rig.serviceNumberId);
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ error: 'phone_number_not_linkable' });
      expect((await unlink(rig.serviceNumberId)).statusCode).toBe(409);
      expect(rig.carrier.requests.length).toBe(before);
      expect(rig.serviceAccount.applications.size).toBe(0);
      expect(rig.carrier.number(SERVICE_NUMBER, rig.serviceAccount.sid)!.voiceApplicationSid).toBeNull();
    });
  });
});
