import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * ON DEMAND: the SIP trunks a super-admin manages, kept at the REAL edge (docs/gossip.md §2, §3).
 * The real routes behind the real sign-in, the real sync as `startVoice` starts it (its 5-minute
 * check included), Postgres, and the edge as a separate process that is killed and started again.
 * Needs both binaries, by env, as `gossip-real-edge.test.ts` does; without them every case is skipped:
 *
 *   GOSSIP_EDGE_BIN=<edge> GOSSIP_SIMTRUNK_BIN=<simulated trunk> \
 *     pnpm exec vitest run -c vitest.config.integration.ts test/integration/telephony/gossip-real-edge-trunks.test.ts
 *
 * What the edge has is read from the edge, by a client of the test's own: the server's client learns
 * of a restart from any answer, so reading through it would start the very sync a case waits for.
 * The edge never gives a password back, so {@link Registrar} checks it: a trunk that registers there
 * has logged in with it.
 */

const { EDGE_BIN, TRUNK_BIN, PORTS, DIR } = vi.hoisted(() => {
  // Not the ports of `gossip-real-edge.test.ts`: files run beside each other.
  const PORTS = { control: 28180, ops: 29190, sip: 25160, trunkSip: 25170, registrar: 25180, nobody: 25190, hook: 28199, tls: 28543, app: 28121 };
  Object.assign(process.env, {
    FF_AGENCY_DIALER: 'true',
    SUPER_ADMIN_JWT_SECRET: 'gossip-trunks-real-edge-secret-0123456789',
    TELEPHONY_CREDENTIAL_KEYS: `v1:${Buffer.alloc(32, 9).toString('base64')}`,
    TELEPHONY_CREDENTIAL_ACTIVE_KEY: 'v1',
    GOSSIP_BASE_URL: `http://127.0.0.1:${PORTS.control}`,
    GOSSIP_CONSUMER: 'agency-test',
    GOSSIP_TOKEN: 'gossip-e2e-control-token-0123456789',
    GOSSIP_CALLBACK_SECRETS: 'gossip-e2e-callback-secret-new-01234,gossip-e2e-callback-secret-old-01234',
    GOSSIP_WEBHOOK_BASE_URL: `https://127.0.0.1:${PORTS.tls}/api/v1/webhooks/gossip`,
    VOICELINK_WEBHOOK_BASE_URL: 'https://agency.test/api/v1/webhooks/voicelink',
    RATE_LIMIT_MAX: '1000000',
    RATE_LIMIT_IP_AUTH_MAX: '1000000',
    RATE_LIMIT_WEBHOOK_MAX: '1000000',
    LOG_LEVEL: 'error',
  });
  return { EDGE_BIN: process.env['GOSSIP_EDGE_BIN'] ?? '', TRUNK_BIN: process.env['GOSSIP_SIMTRUNK_BIN'] ?? '', PORTS, DIR: { path: '' } };
});

import bcrypt from 'bcryptjs';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import dgram from 'node:dgram';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import tls from 'node:tls';
import { GossipClient } from '@magick-comms/gossip-sdk';
import type { GossipTrunk, GossipTrunkSettings, GossipTrunksResponse } from '@magick-agency/contracts/api/platform/super-admin-gossip-trunks';
import { config } from '../../../src/config/index.js';
import { GOSSIP_DIAL_TIMEOUT_MS, setGossipClientForTests } from '../../../src/telephony/gossip/gossip-edge.js';
import { getTestPool } from '../../../../../packages/db/test/helpers/test-db.js';
import { flushTestRedis } from '../../helpers/test-redis.js';
import { superAdminSessionToken } from '../../helpers/super-admin-sign-in.js';
import { trackSuperAdminAuditWrites } from '../../helpers/drain-super-admin-audit.js';
import { digestSettings, ipSettings } from '../../helpers/gossip-trunks.js';
import { closeGossipDb, initGossipDb, seedGossipTenant, startServer, waitFor, type GossipRig } from './gossip-rig.js';

const present = [EDGE_BIN, TRUNK_BIN].every((bin) => bin !== '' && existsSync(bin));
if (!present) console.warn('gossip-real-edge-trunks: skipped, GOSSIP_EDGE_BIN and GOSSIP_SIMTRUNK_BIN must both name a binary');

const PASSWORD = 'pa55-word-one';
const PASSWORD_2 = 'pa55-word-two';
/** Far below the sync's own check (5 minutes): what comes back in this time was not brought by it. */
const SOON_MS = 15_000;

/**
 * A SIP registrar over UDP that accepts one username and password, by digest. It answers OPTIONS
 * too. The simulated trunk's program has no registrar.
 */
class Registrar {
  password = PASSWORD;
  /** The status of each REGISTER that carried credentials. */
  readonly logins: number[] = [];
  readonly #socket = dgram.createSocket('udp4');

  constructor(readonly username: string) {
    this.#socket.on('message', (raw, from) => { this.#answer(raw.toString('latin1'), from); });
  }
  listen(): Promise<void> { return new Promise((r) => { this.#socket.bind(PORTS.registrar, '127.0.0.3', r); }); }
  close(): Promise<void> { return new Promise((r) => { this.#socket.close(() => r()); }); }

  #answer(message: string, from: dgram.RemoteInfo): void {
    const [first = '', ...lines] = message.split('\r\n');
    const [method = ''] = first.split(' ');
    if (method !== 'REGISTER' && method !== 'OPTIONS') return;
    const header = (name: string) => lines.filter((l) => l.toLowerCase().startsWith(`${name}:`));
    let status = '200 OK';
    const extra: string[] = [];
    if (method === 'REGISTER') {
      const auth = header('authorization')[0];
      if (!auth) {
        status = '401 Unauthorized';
        extra.push('WWW-Authenticate: Digest realm="registrar", nonce="0a1b2c3d4e5f", algorithm=MD5');
      } else {
        const field = (name: string) => new RegExp(`[ ,]${name}="([^"]*)"`).exec(auth)?.[1] ?? '';
        const md5 = (s: string) => createHash('md5').update(s).digest('hex');
        const expected = md5(`${md5(`${this.username}:registrar:${this.password}`)}:0a1b2c3d4e5f:${md5(`REGISTER:${field('uri')}`)}`);
        if (field('username') !== this.username || field('response') !== expected) status = '403 Forbidden';
        else extra.push(...header('contact').map((c) => `${c};expires=3600`), 'Expires: 3600');
        this.logins.push(Number(status.slice(0, 3)));
      }
    }
    const to = header('to')[0] ?? '';
    const reply = [`SIP/2.0 ${status}`, ...header('via'), ...header('from'), to.includes('tag=') ? to : `${to};tag=registrar`,
      ...header('call-id'), ...header('cseq'), ...extra, 'Content-Length: 0', '', ''].join('\r\n');
    this.#socket.send(reply, from.port, from.address);
  }
}

let edge: ChildProcess;
let trunk: ChildProcess;
let front: tls.Server;
const fronted = new Set<net.Socket>();
/** Each callback that reached the server through the front, and the status it was answered. */
let callbacks: Array<{ path: string; event: string }> = [];
let answers: number[] = [];
let server: Pick<GossipRig, 'app' | 'stop'>;
let token = '';
let registrar: Registrar | null = null;
/** Every answer of our routes in the case: none may hold a password. */
let said: string[] = [];
const logs: string[] = [];
const audits = trackSuperAdminAuditWrites();
const pool = () => getTestPool();

function run(name: string, bin: string, args: string[], env: Record<string, string>): ChildProcess {
  const child = spawn(bin, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  process.once('exit', () => { child.kill('SIGKILL'); });
  for (const stream of [child.stdout, child.stderr]) stream!.on('data', (d: Buffer) => { logs.push(`${name}: ${d.toString()}`); });
  return child;
}
async function stop(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const gone = new Promise((r) => child.once('exit', r));
  child.kill('SIGKILL');
  await gone;
}
const answersOk = (url: string) => async (): Promise<boolean> => fetch(url).then((r) => r.ok, () => false);
const tail = (): string => logs.slice(-20).join('');

async function startEdge(over: Record<string, string> = {}): Promise<void> {
  const consumer = 'GOSSIP_CONSUMER_AGENCY_TEST_';
  const publicHost = `127.0.0.1:${PORTS.tls}`;
  edge = run('edge', EDGE_BIN, [], {
    GOSSIP_EXTERNAL_IP: '127.0.0.1', GOSSIP_BIND_IP: '127.0.0.1',
    GOSSIP_ALLOW_PRIVATE_EXTERNAL_IP: 'true', GOSSIP_ALLOW_PRIVATE_TRUNK_HOSTS: 'true', GOSSIP_ALLOW_LOOPBACK_CONSUMER_HOSTS: 'true',
    GOSSIP_SIP_UDP_PORT: String(PORTS.sip), GOSSIP_SIP_TCP_PORT: String(PORTS.sip), GOSSIP_RTP_PORTS: '31100-31199',
    GOSSIP_CONTROL_ADDR: `127.0.0.1:${PORTS.control}`, GOSSIP_OPS_ADDR: `127.0.0.1:${PORTS.ops}`,
    GOSSIP_ADMIN_TOKEN: 'gossip-e2e-admin-token-0123456789abcdef', GOSSIP_GLOBAL_CHANNELS: '10',
    GOSSIP_SPOOL_DIR: join(DIR.path, 'spool'), GOSSIP_CONSUMER_CA_FILE: join(DIR.path, 'cert.pem'), GOSSIP_CONSUMERS: 'agency-test',
    [`${consumer}TOKENS`]: config.telephony.gossip.token,
    [`${consumer}CALLBACK_SECRETS`]: config.telephony.gossip.callbackSecrets.join(','),
    [`${consumer}CALLBACK_URL`]: `${config.telephony.gossip.webhookBaseUrl}/events`,
    [`${consumer}ALLOWED_URL_PREFIXES`]: `https://${publicHost}/,wss://${publicHost}/`,
    [`${consumer}RESERVED_CHANNELS`]: '0', [`${consumer}MAX_CHANNELS`]: '5', [`${consumer}CPS`]: '10',
    AWS_EC2_METADATA_DISABLED: 'true',
    ...over,
  });
  await waitFor('the edge ready', async () => {
    if (edge.exitCode !== null) throw new Error(`the edge exited: ${tail()}`);
    return answersOk(`http://127.0.0.1:${PORTS.ops}/readyz`)();
  }, 20_000, tail);
}

/** The test's own view of the edge. */
const atEdge = new GossipClient({ baseUrl: config.telephony.gossip.baseUrl, token: config.telephony.gossip.token });
const edgeTrunk = async (id: string) => (await atEdge.trunks.listAll()).find((t) => t.id === id);
const edgeIds = async (): Promise<string[]> => (await atEdge.trunks.listAll()).map((t) => t.id).sort();

const call = async (method: 'GET' | 'POST' | 'PUT' | 'DELETE', path = '', payload?: Record<string, unknown>) => {
  const res = await server.app.inject({
    method, url: `/super-admin/gossip/trunks${path}`, headers: { authorization: `Bearer ${token}` }, ...(payload ? { payload } : {}),
  });
  said.push(res.body);
  return { status: res.statusCode, text: res.body, body: res.body ? res.json() : null };
};
const list = async (): Promise<GossipTrunksResponse> => (await call('GET')).body;
const statusOf = async (id: string) => (await list()).trunks.find((t) => t.id === id)!.status;

/** On the simulated trunk; the regular check off, so nothing but the case asks the trunk anything. */
const onTrunk = (over: Partial<GossipTrunkSettings> = {}) =>
  ipSettings({ host: '127.0.0.2', port: PORTS.trunkSip, options: { enabled: false, interval_s: 30 }, ...over });
/** On the registrar, which says whether the password was right. */
const onRegistrar = (over: Partial<GossipTrunkSettings> = {}) => digestSettings({
  host: '127.0.0.3', port: PORTS.registrar, auth: { mode: 'digest', username: 'agency', realm: 'registrar' },
  register: { enabled: true, expires_s: 3600, contact_user: 'agency-line' }, options: { enabled: false, interval_s: 30 }, ...over,
});

const create = async (label: string, settings: GossipTrunkSettings, password?: string): Promise<GossipTrunk> => {
  const r = await call('POST', '', { label, tenant_id: null, enabled: true, settings, ...(password ? { password } : {}) });
  expect(r.status, r.text).toBe(201);
  return r.body.trunk;
};
const edit = async (t: GossipTrunk, over: Record<string, unknown>): Promise<GossipTrunk> => {
  const r = await call('PUT', `/${t.id}`, { label: t.label, enabled: t.enabled, settings: t.settings, expected_updated_at: t.updated_at, ...over });
  expect(r.status, r.text).toBe(200);
  return r.body.trunk;
};
const remove = async (t: GossipTrunk): Promise<void> => { expect((await call('DELETE', `/${t.id}`)).status).toBe(204); };

/** Rows as the routes would write them, for a list too long to click together. */
async function insertTrunks(n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    await pool().query(
      'INSERT INTO gossip_trunks (id, label, tenant_id, enabled, config, created_by, updated_by) VALUES ($1, $2, NULL, true, $3, $1, $1)',
      [randomUUID(), `Bulk ${i}`, JSON.stringify(onTrunk({ max_channels: i + 1 }))]);
  }
}

/** The edge has the enabled rows of the database, each with its settings, and nothing else. */
async function edgeEqualsDatabase(): Promise<number> {
  const { rows } = await pool().query<{ id: string; config: GossipTrunkSettings }>('SELECT id, config FROM gossip_trunks WHERE enabled ORDER BY id');
  const has = (await atEdge.trunks.listAll()).sort((a, b) => (a.id < b.id ? -1 : 1)).map((t) => ({
    id: t.id, host: t.host, port: t.port, transport: t.transport, auth: t.auth, register: t.register.enabled, number_format: t.number_format,
    country_code: t.country_code, caller_id_header: t.caller_id_header, allowed_prefixes: t.allowed_prefixes,
    max_channels: t.max_channels, cps: t.cps, options: t.options,
  }));
  expect(has).toEqual(rows.map(({ id, config: c }) => ({
    id, host: c.host, port: c.port, transport: c.transport,
    auth: { mode: c.auth.mode, username: c.auth.username ?? null, realm: c.auth.realm ?? null, password_set: c.auth.mode === 'digest' },
    register: c.register.enabled, number_format: c.number_format, country_code: c.country_code, caller_id_header: c.caller_id_header,
    allowed_prefixes: c.allowed_prefixes, max_channels: c.max_channels, cps: c.cps, options: c.options,
  })));
  return rows.length;
}
const soon = <T>(probe: () => Promise<T>, timeout = SOON_MS): Promise<T> => vi.waitFor(probe, { timeout, interval: 25 });
const registered = (id: string) => soon(async () => { expect((await edgeTrunk(id))?.registration).toMatchObject({ state: 'registered' }); });
const startedEvents = () => callbacks.filter((c) => c.event === 'edge-started').length;

describe.skipIf(!present)('trunks on the real edge', () => {
  beforeAll(async () => {
    initGossipDb();
    DIR.path = mkdtempSync(join(tmpdir(), 'gossip-real-edge-trunks-'));
    mkdirSync(join(DIR.path, 'spool'), { mode: 0o700 });
    const [key, cert] = [join(DIR.path, 'key.pem'), join(DIR.path, 'cert.pem')];
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=127.0.0.1',
      '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert], { stdio: 'pipe' });
    front = tls.createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (socket) => {
      const back = net.connect(PORTS.app, '127.0.0.1');
      socket.on('data', (d) => {
        const text = d.toString('latin1');
        const path = /^POST (\S+) HTTP/.exec(text)?.[1];
        const event = /"event":\s*"([^"]+)"/.exec(text)?.[1];
        if (path) callbacks.push({ path, event: event ?? '' });
        else if (event && callbacks.length > 0) callbacks.at(-1)!.event = event;
      });
      back.on('data', (d) => { const status = /^HTTP\/1\.1 (\d{3})/.exec(d.toString('latin1'))?.[1]; if (status) answers.push(Number(status)); });
      socket.pipe(back).pipe(socket);
      fronted.add(back);
      back.once('close', () => { fronted.delete(back); });
      for (const [a, b] of [[socket, back], [back, socket]] as const) { a.on('error', () => b.destroy()); a.on('close', () => b.destroy()); }
    });
    await new Promise<void>((resolve) => { front.listen(PORTS.tls, '127.0.0.1', resolve); });
    trunk = run('trunk', TRUNK_BIN, ['-ip', '127.0.0.2', '-port', String(PORTS.trunkSip), '-hook', `127.0.0.1:${PORTS.hook}`, '-target', `127.0.0.1:${PORTS.sip}`], {});
    await waitFor('the trunk ready', answersOk(`http://127.0.0.1:${PORTS.hook}/calls`), 10_000, tail);
  }, 60_000);

  const boot = async (): Promise<void> => {
    server = await startServer({ port: PORTS.app });
    const email = `root-${randomUUID()}@example.test`;
    await pool().query(`INSERT INTO super_admins (email, password_hash, name, status) VALUES ($1, $2, 'Root', 'active')`, [email, await bcrypt.hash('RootPassword123!', 4)]);
    token = await superAdminSessionToken(server.app, email, 'RootPassword123!');
  };
  const halt = async (): Promise<void> => {
    const timer = setInterval(() => { for (const s of fronted) s.destroy(); }, 1_000);
    try { await server?.stop(); } finally { clearInterval(timer); }
  };

  beforeEach(async () => {
    await seedGossipTenant();
    await flushTestRedis();
    [callbacks, answers, said] = [[], [], []];
    registrar = new Registrar('agency');
    await registrar.listen();
    await startEdge();
    await boot();
    // The first edge's own message, so that a later one is a restart's.
    await waitFor('the first edge-started taken', () => startedEvents() >= 1 && answers.at(-1) === 200, 20_000, tail);
  }, 60_000);
  afterEach(async () => {
    try { await halt(); } finally {
      await stop(edge);
      await registrar?.close();
      setGossipClientForTests(null);
      await audits.drain();
    }
    for (const text of said) for (const secret of [PASSWORD, PASSWORD_2]) expect(text).not.toContain(secret);
  }, 60_000);
  afterAll(async () => {
    audits.restore();
    await stop(trunk);
    front?.close();
    if (DIR.path) rmSync(DIR.path, { recursive: true, force: true });
    await closeGossipDb();
  }, 60_000);

  it('a new trunk is at the edge with its settings, logs in with its password, and no answer of ours holds that', async () => {
    const settings = onRegistrar({
      number_format: 'national_0', country_code: '91', caller_id_header: 'p_asserted_identity', allowed_prefixes: ['+91', '+9198'],
      max_channels: 7, cps: 1.5, options: { enabled: true, interval_s: 45 },
    });
    const t = await create('Main', settings, PASSWORD);
    expect(t).toMatchObject({ password_set: true, enabled: true, settings });
    await soon(async () => { expect(await edgeTrunk(t.id)).toBeDefined(); });
    expect(await edgeTrunk(t.id)).toMatchObject({
      ...settings, auth: { mode: 'digest', username: 'agency', realm: 'registrar', password_set: true },
    });
    expect(await edgeEqualsDatabase()).toBe(1);
    await registered(t.id);
    expect(registrar!.logins).toEqual([200]);
    expect(await statusOf(t.id)).toMatchObject({ sync: 'synced', code: null, field: null, registration: 'registered', active_calls: 0 });

    await audits.drain();
    const kept = [(await pool().query(`SELECT * FROM super_admin_audit_log WHERE resource_type = 'gossip_trunk'`)).rows, (await pool().query('SELECT * FROM gossip_trunks')).rows];
    expect(kept[0]).toHaveLength(1);
    for (const text of [...said, JSON.stringify(kept), JSON.stringify(await atEdge.trunks.listAll())]) expect(text).not.toContain(PASSWORD);
  }, 60_000);

  it('edited, disabled, enabled and deleted: the edge follows, and the last one disabled leaves none', async () => {
    let a = await create('A', onRegistrar(), PASSWORD);
    let b = await create('B', onTrunk());
    await soon(async () => { expect(await edgeEqualsDatabase()).toBe(2); });
    await registered(a.id);

    // The password is kept, and it is still the right one: the edge logs in again after the change.
    const before = registrar!.logins.length;
    a = await edit(a, { settings: { ...a.settings, max_channels: 3, number_format: 'e164_digits', allowed_prefixes: [] } });
    await soon(async () => { expect(await edgeTrunk(a.id)).toMatchObject({ max_channels: 3, number_format: 'e164_digits', allowed_prefixes: [] }); });
    await soon(async () => { expect(registrar!.logins.slice(before)).toContain(200); });
    expect(registrar!.logins).not.toContain(403);
    // A new password alone changes nothing one can see at the edge; the trunk's login shows it.
    registrar!.password = PASSWORD_2;
    const changed = registrar!.logins.length;
    a = await edit(a, { password: PASSWORD_2 });
    await soon(async () => { expect(registrar!.logins.slice(changed)).toContain(200); });
    expect(registrar!.logins).not.toContain(403);
    await soon(async () => { expect(await edgeEqualsDatabase()).toBe(2); });

    a = await edit(a, { enabled: false });
    await soon(async () => { expect(await edgeIds()).toEqual([b.id]); });
    await soon(async () => { expect(await statusOf(a.id)).toMatchObject({ sync: 'off', state: null }); });
    a = await edit(a, { enabled: true });
    await soon(async () => { expect(await edgeEqualsDatabase()).toBe(2); });
    await registered(a.id);

    await remove(a);
    await soon(async () => { expect(await edgeIds()).toEqual([b.id]); });
    b = await edit(b, { enabled: false });
    await soon(async () => { expect(await edgeIds()).toEqual([]); });
    b = await edit(b, { enabled: true });
    await soon(async () => { expect(await edgeIds()).toEqual([b.id]); });
    await remove(b);
    await soon(async () => { expect(await edgeIds()).toEqual([]); });
    expect((await list()).trunks).toEqual([]);
  }, 90_000);

  it('a trunk the edge refuses says so and why; the others still go, and put right it goes too', async () => {
    // An address no trunk can have; the form does not judge addresses.
    const bad = await create('Bad', onTrunk({ host: '169.254.10.10' }));
    const good = await create('Good', onTrunk());
    await soon(async () => { expect(await edgeIds()).toEqual([good.id]); });
    await soon(async () => { expect(await statusOf(bad.id)).toMatchObject({ sync: 'refused', code: 'invalid_trunk_host', state: null }); });
    expect(await statusOf(good.id)).toMatchObject({ sync: 'synced', code: null });
    expect((await list()).edge).toMatchObject({ reachable: true, problem: null });
    const again = await call('POST', '/sync');
    expect(again.body).toEqual({ outcome: 'complete', pushed: 1, problems: 1 });

    const right = await edit(bad, { settings: onTrunk({ max_channels: 2 }) });
    await soon(async () => { expect(await edgeEqualsDatabase()).toBe(2); });
    await soon(async () => { expect(await statusOf(bad.id)).toMatchObject({ sync: 'synced', code: null }); });

    // One the edge already has, edited into a refusal: it says so, and the edge keeps the settings it had.
    await edit(right, { settings: { ...right.settings, host: '169.254.10.10' } });
    await soon(async () => { expect(await statusOf(bad.id)).toMatchObject({ sync: 'refused', code: 'invalid_trunk_host' }); });
    expect(await edgeTrunk(bad.id)).toMatchObject({ host: '127.0.0.2', max_channels: 2 });
  }, 60_000);

  it('one trunk more than the edge allows us is refused; with another one gone it goes', async () => {
    await stop(edge);
    await startEdge({ GOSSIP_CONSUMER_AGENCY_TEST_MAX_TRUNKS: '1' });
    const first = await create('First', onTrunk());
    await soon(async () => { expect(await edgeIds()).toEqual([first.id]); });
    const second = await create('Second', onTrunk());
    await soon(async () => { expect(await statusOf(second.id)).toMatchObject({ sync: 'refused', code: 'invalid_request', field: 'trunk_id' }); });
    expect(await edgeIds()).toEqual([first.id]);
    await edit(first, { enabled: false });
    await soon(async () => { expect(await edgeIds()).toEqual([second.id]); });
    await soon(async () => { expect(await statusOf(second.id)).toMatchObject({ sync: 'synced' }); });
  }, 60_000);

  it('an edge killed and started empty says so, signed, and has every trunk back at once', async () => {
    const digest = await create('Login', onRegistrar(), PASSWORD);
    for (let i = 0; i < 4; i++) await create(`Plain ${i}`, onTrunk({ max_channels: i + 1 }));
    await soon(async () => { expect(await edgeEqualsDatabase()).toBe(5); });
    await registered(digest.id);
    // Settled: with nothing owed, only the edge's message or the 5-minute check starts a sync.
    await soon(async () => { expect((await list()).edge).toMatchObject({ sync: 'synced', problem: null }); });
    const [events, answered, logins, bootId] = [startedEvents(), answers.length, registrar!.logins.length, (await atEdge.health()).boot_id];

    await stop(edge);
    const spawned = performance.now();
    await startEdge();
    const ready = performance.now();
    await soon(async () => { expect(await edgeEqualsDatabase()).toBe(5); });
    const back = performance.now();
    console.info(`gossip-real-edge-trunks: 5 trunks back ${Math.round(back - spawned)} ms after the start, ${Math.round(back - ready)} ms after ready`);

    expect((await atEdge.health()).boot_id).not.toBe(bootId);
    expect(startedEvents()).toBe(events + 1);
    expect(callbacks.at(-1)).toEqual({ path: '/api/v1/webhooks/gossip/events', event: 'edge-started' });
    await waitFor('its answer', () => answers.length > answered);
    expect(answers.slice(answered)).toEqual([200]);
    await registered(digest.id);
    expect(registrar!.logins.slice(logins)).toEqual([200]);
  }, 60_000);

  it('killed in the middle of a push, with edits made while it is down: once back, it equals the database', async () => {
    // The push at the server's own boot, so all 40 go in one run, 16 at a time.
    await halt();
    await insertTrunks(40);
    let [puts, accepted] = [0, 0];
    const { gossip } = config.telephony;
    setGossipClientForTests(new GossipClient({
      baseUrl: gossip.baseUrl, token: gossip.token, dialTimeoutMs: GOSSIP_DIAL_TIMEOUT_MS,
      // The real network; it only says when the 25th trunk is about to go, and the edge dies then.
      fetch: async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const put = init?.method === 'PUT';
        if (put && ++puts === 25) edge.kill('SIGKILL');
        const res = await fetch(input, init);
        if (put && res.ok) accepted++;
        return res;
      },
    }), gossip);
    await boot();
    await waitFor('the edge gone', () => edge.signalCode === 'SIGKILL', 10_000, tail);
    const cutAt = accepted;
    expect(cutAt).toBeGreaterThan(0);
    expect(cutAt).toBeLessThan(40);

    const down = await list();
    expect(down.edge).toMatchObject({ reachable: false });
    const [a, b, c] = down.trunks as [GossipTrunk, GossipTrunk, GossipTrunk];
    await edit(a, { settings: { ...a.settings, max_channels: 99, caller_id_header: 'p_preferred_identity' } });
    await edit(b, { enabled: false });
    await remove(c);
    const added = await create('Added while down', onRegistrar(), PASSWORD);
    await soon(async () => { expect((await list()).edge).toMatchObject({ reachable: false, sync: 'failing', problem: 'unreachable' }); });
    expect(await statusOf(added.id)).toMatchObject({ sync: 'pending', state: null });

    await startEdge();
    const ready = performance.now();
    await soon(async () => { expect(await edgeEqualsDatabase()).toBe(39); });
    console.info(`gossip-real-edge-trunks: ${cutAt} of 40 were in at the kill; 39 back ${Math.round(performance.now() - ready)} ms after ready`);
    expect(await edgeTrunk(a.id)).toMatchObject({ max_channels: 99, caller_id_header: 'p_preferred_identity' });
    await registered(added.id);
    await soon(async () => {
      const page = await list();
      expect(page.edge).toMatchObject({ reachable: true, sync: 'synced', problem: null });
      expect(page.trunks.map((t) => t.status.sync).sort()).toEqual(['off', ...Array<string>(39).fill('synced')]);
    });
  }, 90_000);

  it('the page tells an answering trunk, a dead one and a login refused apart, and an edge that is down', async () => {
    const up = await create('Up', onTrunk());
    const down = await create('Down', onTrunk({ host: '127.0.0.2', port: PORTS.nobody }));
    registrar!.password = 'another one';
    const login = await create('Login', onRegistrar(), PASSWORD);
    await soon(async () => { expect(await edgeEqualsDatabase()).toBe(3); });
    expect(await statusOf(up.id)).toMatchObject({ sync: 'synced', state: 'unknown', registration: 'disabled' });
    // The edge's own check, asked for now: its schedule starts somewhere in the first interval. Three
    // failures in a row are `down` to it.
    await atEdge.trunks.check(up.id);
    for (let i = 0; i < 3; i++) await atEdge.trunks.check(down.id);
    await soon(async () => {
      const page = await list();
      expect(page.edge).toMatchObject({ reachable: true, draining: false, contested: false, sync: 'synced', problem: null });
      const of = (id: string) => page.trunks.find((t) => t.id === id)!.status;
      expect(of(up.id)).toEqual({ sync: 'synced', code: null, field: null, state: 'up', registration: 'disabled', active_calls: 0 });
      expect(of(down.id)).toEqual({ sync: 'synced', code: null, field: null, state: 'down', registration: 'disabled', active_calls: 0 });
      expect(of(login.id)).toMatchObject({ sync: 'synced', registration: 'failed' });
    });

    await stop(edge);
    const asked = performance.now();
    const page = await list();
    expect(performance.now() - asked).toBeLessThan(3_000);
    expect(page.edge).toMatchObject({ reachable: false });
    expect(page.trunks).toHaveLength(3);
    for (const t of page.trunks) expect(t.status).toMatchObject({ state: null, registration: null, active_calls: null });
    // An edit while it is down is saved, and the page says that it is not there yet.
    await edit(up, { settings: { ...up.settings, max_channels: 4 } });
    await soon(async () => { expect((await list()).edge).toMatchObject({ reachable: false, sync: 'failing', problem: 'unreachable' }); });
    expect(await statusOf(up.id)).toMatchObject({ sync: 'pending', state: null });
  }, 90_000);

  it('a trunk whose password does not open is left as it is at the edge, and the others go', async () => {
    const locked = await create('Locked', onRegistrar(), PASSWORD);
    const other = await create('Other', onTrunk());
    await soon(async () => { expect(await edgeEqualsDatabase()).toBe(2); });
    await registered(locked.id);
    const had = (await edgeTrunk(locked.id))!;

    // Its seal is broken and its settings changed under it: neither may reach the edge.
    await pool().query(
      `UPDATE gossip_trunks SET password_ciphertext = set_byte(password_ciphertext, 20, get_byte(password_ciphertext, 20) # 255),
              config = jsonb_set(config, '{max_channels}', '1') WHERE id = $1`, [locked.id]);
    const changed = await edit(other, { settings: { ...other.settings, max_channels: 6 } });
    await soon(async () => { expect(await edgeTrunk(other.id)).toMatchObject({ max_channels: 6 }); });
    await soon(async () => { expect(await statusOf(locked.id)).toMatchObject({ sync: 'password_unreadable', registration: 'registered' }); });
    expect(await statusOf(other.id)).toMatchObject({ sync: 'synced' });
    expect(await edgeTrunk(locked.id)).toMatchObject({ max_channels: had.max_channels, updated_at: had.updated_at, registration: { state: 'registered' } });
    // Nor is it taken for one that is gone when it is the only one left.
    await edit(changed, { enabled: false });
    await soon(async () => { expect(await edgeIds()).toEqual([locked.id]); });

    // An edge that starts empty is not given it, until its password is entered again.
    await stop(edge);
    await startEdge();
    const third = await create('Third', onTrunk());
    await soon(async () => { expect(await edgeIds()).toEqual([third.id]); });
    expect(await statusOf(locked.id)).toMatchObject({ sync: 'password_unreadable', state: null });
    const row = (await list()).trunks.find((t) => t.id === locked.id)!;
    await edit(row, { password: PASSWORD });
    await soon(async () => { expect(await edgeEqualsDatabase()).toBe(2); });
    await registered(locked.id);
  }, 90_000);
});
