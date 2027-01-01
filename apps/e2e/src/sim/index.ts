/**
 * The simulator: one HTTP server standing in for every vendor the server and the console talk
 * to, plus `/_sim/*`, the control API specs use to script the "customer" and read what the
 * vendors received.
 *
 *   /identitytoolkit.googleapis.com/*, /securetoken.googleapis.com/*   fake Firebase Auth (the browser, and
 *                                                                     firebase-admin's emulator-mode lookups)
 *   /s3/<bucket>/<key>                                                fake S3
 *   /mailjet/v3.1/send                                                Mailjet mailbox
 *   /recordings/<path>                                                the recording host
 *   /openai/v1/chat/completions, /gemini/*                            AI endpoints
 *   /plivo/v1/Account/<auth_id>/*                                     Plivo's REST API (the preload sends api.plivo.com
 *                                                                     here): one mock account per tenant's account
 *   /twilio/2010-04-01/Accounts/<sid>/*                               Twilio's REST API (api.twilio.com), as Plivo's
 *   /mv/integrations/v1/*                                           MagickVoice's v1 API (`/me`, connections,
 *                                                                     templates, messages, automations, runs,
 *                                                                     events), the server's
 *                                                                     AGENCY_MAGICKVOICE_BASE_URL; events are
 *                                                                     also POSTed, signed, to an account's webhook
 *   /_sim/*                                                           control
 *
 * VoiceLink runs on a port of its own (the server's own test mock); its base URL is in
 * `GET /_sim/health` and goes into the server's `VOICELINK_BASE_URL`.
 */
import http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { FakeFirebaseAuth } from './firebase-auth.js';
import { FakeS3 } from './s3.js';
import { Ai, FAULT_VENDORS, Faults, Mailbox, handleGemini, recordingWav, type FaultVendor } from './vendors.js';
import { INTEGRATIONS_API_PREFIX, IntegrationsApiSim, type SimRefusal } from './integrations.js';
import type { SimConnectionInput, SimMessageFailureCode, SimMessageStatus, SimSendFailure, SimTemplateInput } from './integrations-messaging.js';
import type { SimAutomationChange, SimAutomationInput, SimDelivery, SimEvent, SimRunStatus, SimRunStepChange, SimTamper } from './integrations-events.js';
import { Cues, VoicelinkSim, sleep, type SimCall } from './voicelink.js';
import { PLIVO_PREFIX, PlivoSim } from './plivo.js';
import { TWILIO_PREFIX, TwilioSim } from './twilio.js';
import { PERSONA_BY_SUFFIX, PERSONA_NAMES, normaliseNumber, runSeed, type Persona, type PersonaName } from './personas.js';

export interface SimOptions {
  port: number;
  host?: string;
  projectId: string;
  voicelink: { username: string; password: string };
  /** The server's loopback origin, where carrier webhooks and media sockets go. */
  serverOrigin: string;
  /** What `random` customers draw from (`personas.ts`): one seed and one number give the same call. Default: a fresh one. */
  seed?: number;
}

/** The vendor a request is for, when it is one a spec can make fail. */
function vendorOf(path: string): FaultVendor | null {
  if (path.startsWith('/mailjet/')) return 'mail';
  if (path.startsWith('/s3')) return 's3';
  if (path.startsWith('/openai/')) return 'openai';
  if (path.startsWith('/gemini/')) return 'gemini';
  if (path.startsWith('/recordings/')) return 'recordings';
  if (path.startsWith(`${INTEGRATIONS_API_PREFIX}/`)) return 'integrations';
  if (path.startsWith('/identitytoolkit') || path.startsWith('/securetoken')) return 'firebase';
  return null;
}

const PERSONAS = new Set<PersonaName>(PERSONA_NAMES);

export class Simulator {
  readonly firebase: FakeFirebaseAuth;
  readonly s3 = new FakeS3();
  readonly mail = new Mailbox();
  readonly ai = new Ai();
  readonly faults = new Faults();
  readonly integrations = new IntegrationsApiSim();
  readonly voicelink: VoicelinkSim;
  readonly plivo: PlivoSim;
  readonly twilio: TwilioSim;
  /** Per-number persona overrides and the spec's cues, shared by every carrier. */
  readonly overrides = new Map<string, Persona>();
  readonly cues = new Cues();
  private readonly seedValue: number;
  private server: http.Server | null = null;
  private readonly sockets = new Set<Socket>();
  private port = 0;

  constructor(private readonly opts: SimOptions) {
    this.firebase = new FakeFirebaseAuth(opts.projectId);
    this.seedValue = opts.seed ?? runSeed(undefined);
    const shared = { serverOrigin: () => opts.serverOrigin, overrides: this.overrides, cues: this.cues, seed: this.seedValue };
    this.voicelink = new VoicelinkSim({ ...opts.voicelink, ...shared });
    this.plivo = new PlivoSim(shared);
    this.twilio = new TwilioSim(shared);
  }

  get seed(): number {
    return this.seedValue;
  }

  /** Every call a carrier placed or took (to `number` only, when given), oldest first. */
  calls(number?: string | null): SimCall[] {
    const all = [...this.voicelink.calls, ...this.plivo.calls, ...this.twilio.calls].sort((a, b) => a.placedAt - b.placedAt);
    if (!number) return all;
    const key = normaliseNumber(number);
    return all.filter((c) => c.number === key);
  }

  /**
   * Every customer still on a call hangs up, and every `on_cue` customer still ringing gives up
   * (a no answer); this waits (up to `timeoutMs`) until each of those calls has ended at its
   * carrier. Run after every test, so no call outlives the test that placed it. The number of
   * calls that were answered and live.
   */
  async hangupAll(timeoutMs = 10_000): Promise<number> {
    const n = this.voicelink.liveCount + this.plivo.liveCount + this.twilio.liveCount;
    const deadline = Date.now() + timeoutMs;
    // A call still ringing may be answered meanwhile: hang up again until none is left.
    do {
      for (const carrier of [this.voicelink, this.plivo, this.twilio]) carrier.hangupEveryone();
      this.cues.giveUpAll();
      if (this.calls().every((c) => c.state === 'ended')) break;
      await sleep(100);
    } while (Date.now() < deadline);
    return n;
  }

  get origin(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  async start(): Promise<void> {
    await this.voicelink.start();
    await this.twilio.start();
    const server = http.createServer((req, res) => {
      this.handle(req, res).catch((err: unknown) => {
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
      });
    });
    server.on('connection', (s) => { this.sockets.add(s); s.on('close', () => this.sockets.delete(s)); });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.opts.port, this.opts.host ?? '127.0.0.1', () => resolve());
    });
    this.server = server;
    this.port = (server.address() as AddressInfo).port;
  }

  async stop(): Promise<void> {
    await this.voicelink.stop();
    await this.plivo.stop();
    await this.twilio.stop();
    if (!this.server) return;
    const s = this.server;
    this.server = null;
    for (const sock of this.sockets) sock.destroy();
    await new Promise<void>((r) => s.close(() => r()));
  }

  reset(): void {
    this.voicelink.reset();
    this.plivo.reset();
    this.twilio.reset();
    this.overrides.clear();
    this.cues.clear();
    this.mail.reset();
    this.ai.reset();
    this.faults.clear();
    this.s3.reset();
    this.integrations.reset();
    // Firebase accounts stay: a reset between specs must not sign every seeded user out.
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks);
    const url = new URL(req.url ?? '/', 'http://sim.local');
    const method = req.method ?? 'GET';
    const path = url.pathname;
    const json = (status: number, payload: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
      res.end(JSON.stringify(payload));
    };
    const bodyJson = (): Record<string, unknown> => {
      try { return raw.length ? (JSON.parse(raw.toString('utf8')) as Record<string, unknown>) : {}; } catch { return {}; }
    };

    const vendor = vendorOf(path);
    if (vendor && this.faults.take(vendor, res)) return;
    if (this.firebase.handle(path, raw.toString('utf8'), String(req.headers['content-type'] ?? ''), res, req)) return;
    if (path.startsWith('/s3/') || path === '/s3') return this.s3.handle(method, url, raw, req.headers, res);
    if (path === '/mailjet/v3.1/send') return this.mail.handleSend(raw.toString('utf8'), res);
    if (path.startsWith('/recordings/')) {
      // Longer than any call a spec makes: one shorter than its call is taken as cut off and not transcribed.
      const wav = recordingWav(45);
      res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': String(wav.length) });
      res.end(method === 'HEAD' ? undefined : wav);
      return;
    }
    if (path.startsWith('/openai/') && path.endsWith('/chat/completions')) {
      return this.ai.handleChatCompletion(raw.toString('utf8'), res);
    }
    if (path.startsWith('/gemini/')) {
      if (path.endsWith(':generateContent')) this.ai.requests.push({ vendor: 'gemini', at: Date.now(), prompt: '' });
      return handleGemini(method, url, this.origin, res);
    }
    if (path.startsWith(`${PLIVO_PREFIX}/`)) {
      return this.plivo.handle({ method, path: path.slice(PLIVO_PREFIX.length), search: url.search, headers: req.headers, body: raw }, res);
    }
    if (path.startsWith(`${TWILIO_PREFIX}/`)) {
      return this.twilio.handle({ method, path: path.slice(TWILIO_PREFIX.length), search: url.search, headers: req.headers, body: raw }, res);
    }
    if (path.startsWith(`${INTEGRATIONS_API_PREFIX}/`)) {
      return this.integrations.handle({
        method, path: path.slice(INTEGRATIONS_API_PREFIX.length), search: url.search, headers: req.headers, body: raw.toString('utf8'),
      }, res);
    }

    // ── control ──
    if (path === '/_sim/health') {
      return json(200, { ok: true, voicelinkBaseUrl: this.voicelink.baseUrl, personas: PERSONA_BY_SUFFIX, seed: this.seed });
    }
    if (path === '/_sim/reset' && method === 'POST') {
      this.reset();
      return json(200, { ok: true });
    }
    if (path === '/_sim/firebase/users' && method === 'POST') {
      const b = bodyJson();
      const user = this.firebase.upsertUser(String(b['email']), String(b['password']), b['displayName'] ? String(b['displayName']) : undefined);
      return json(200, { localId: user.localId, email: user.email });
    }
    if (path === '/_sim/firebase/token' && method === 'POST') {
      const b = bodyJson();
      // With a password, the user is registered (or their password set) first; without one, the
      // user must already be registered, and their password is left as it is.
      const user = b['password'] !== undefined
        ? this.firebase.upsertUser(String(b['email']), String(b['password']))
        : this.firebase.userByEmail(String(b['email']));
      if (!user) return json(404, { error: `no fake Firebase user ${String(b['email'])}` });
      const ago = Number(b['signedInAgoSeconds'] ?? 0);
      // They were there when they signed in (a sign-in before the account is one Firebase revoked).
      user.createdAt = Math.min(user.createdAt, Date.now() - ago * 1000 - 1000);
      return json(200, { idToken: this.firebase.idToken(user, ago) });
    }
    if (path === '/_sim/firebase/sms' && method === 'GET') {
      return json(200, { code: this.firebase.smsCode(url.searchParams.get('to') ?? '') });
    }
    if (path === '/_sim/calls' && method === 'GET') {
      const since = Number(url.searchParams.get('since') ?? '0') || 0;
      return json(200, { calls: this.calls(url.searchParams.get('number')).filter((c) => c.placedAt >= since) });
    }
    if (path === '/_sim/calls/hangup-all' && method === 'POST') {
      return json(200, { hungUp: await this.hangupAll() });
    }
    const hangup = /^\/_sim\/calls\/([^/]+)\/hangup$/.exec(path);
    if (hangup && method === 'POST') {
      const number = decodeURIComponent(hangup[1]!);
      const ok = this.plivo.hangup(number) || this.twilio.hangup(number) || this.voicelink.hangup(number);
      return json(ok ? 200 : 404, { ok });
    }
    // An `on_cue` customer still ringing answers now (the oldest such call to the number).
    const answer = /^\/_sim\/calls\/([^/]+)\/answer$/.exec(path);
    if (answer && method === 'POST') {
      const ok = this.cues.answer(decodeURIComponent(answer[1]!));
      return json(ok ? 200 : 404, { ok });
    }
    if (path === '/_sim/personas' && method === 'POST') {
      const b = bodyJson();
      const persona = String(b['persona']) as PersonaName;
      if (!PERSONAS.has(persona)) return json(400, { error: `unknown persona ${persona}` });
      const num = (k: 'ringMs' | 'talkMs' | 'answerProbability' | 'minRingMs') => (typeof b[k] === 'number' ? { [k]: b[k] as number } : {});
      this.overrides.set(normaliseNumber(String(b['number'])), {
        name: persona, ...num('ringMs'), ...num('talkMs'), ...num('answerProbability'), ...num('minRingMs'),
      });
      return json(200, { ok: true });
    }
    if (path === '/_sim/plivo/accounts' && method === 'POST') {
      const b = bodyJson();
      return json(200, { account: await this.plivo.createAccount(typeof b['numbers'] === 'number' ? { numbers: b['numbers'] } : {}) });
    }
    if (path === '/_sim/plivo/requests' && method === 'GET') {
      return json(200, { requests: this.plivo.requests(url.searchParams.get('authId')) });
    }
    if (path === '/_sim/twilio/accounts' && method === 'POST') {
      const b = bodyJson();
      return json(200, { account: this.twilio.createAccount(typeof b['numbers'] === 'number' ? { numbers: b['numbers'] } : {}) });
    }
    // A customer rings one of our numbers, on the carrier whose account holds it.
    if (path === '/_sim/inbound' && method === 'POST') {
      const b = bodyJson();
      const call = { from: String(b['from']), to: String(b['to']), ...(typeof b['talkMs'] === 'number' ? { talkMs: b['talkMs'] } : {}) };
      try {
        return json(200, { call: this.twilio.owns(call.to) ? this.twilio.ringInbound(call) : this.plivo.ringInbound(call) });
      } catch (err) {
        return json(400, { error: err instanceof Error ? err.message : String(err) });
      }
    }
    // The next `times` requests to a vendor, or dials on a carrier, are answered `status`.
    if (path === '/_sim/faults' && method === 'POST') {
      const b = bodyJson();
      const [name, status, times] = [String(b['vendor']), Number(b['status'] ?? 500), Number(b['times'] ?? 1)];
      try {
        if (name === 'voicelink') this.voicelink.failDials(status, times);
        else if (name === 'plivo') this.plivo.failDials(String(b['account']), status, times);
        else if (name === 'twilio') this.twilio.failDials(String(b['account']), status, times);
        else if ((FAULT_VENDORS as readonly string[]).includes(name)) this.faults.set(name as FaultVendor, status, times);
        else return json(400, { error: `unknown vendor ${name}` });
      } catch (err) {
        return json(400, { error: err instanceof Error ? err.message : String(err) });
      }
      return json(200, { ok: true });
    }
    if (path === '/_sim/faults' && method === 'GET') {
      return json(200, { hits: Object.fromEntries(FAULT_VENDORS.map((v) => [v, this.faults.hitsOf(v)])) });
    }
    if (path === '/_sim/plivo/answer-url' && method === 'GET') {
      const answerUrl = this.plivo.answerUrl(url.searchParams.get('number') ?? '');
      return json(answerUrl ? 200 : 404, { answerUrl });
    }
    // After every test: no fault, no persona set for a number and no scripted answer outlives it.
    if (path === '/_sim/faults' && method === 'DELETE') {
      this.faults.clear();
      for (const carrier of [this.voicelink, this.plivo, this.twilio]) carrier.clearFaults();
      this.overrides.clear();
      this.ai.answer({});
      return json(200, { ok: true });
    }
    if (path === '/_sim/ai/answer' && method === 'POST') {
      this.ai.answer(bodyJson());
      return json(200, { ok: true });
    }
    if (path === '/_sim/ai/requests' && method === 'GET') {
      return json(200, { requests: this.ai.requests });
    }
    if (path === '/_sim/mail' && method === 'GET') {
      const to = url.searchParams.get('to');
      return json(200, { messages: to ? this.mail.to(to) : this.mail.sent });
    }
    if (path === '/_sim/s3' && method === 'GET') {
      return json(200, { keys: this.s3.keys(url.searchParams.get('bucket') ?? 'e2e-bucket') });
    }
    if (path === '/_sim/integrations/keys' && method === 'POST') {
      const b = bodyJson();
      try {
        this.integrations.register(String(b['apiKey']), {
          ...(b['integration'] ? { integration: b['integration'] as { id: string; name: string } } : {}),
          ...(b['account'] ? { account: b['account'] as { id: string; name: string } } : {}),
          ...(b['tenant'] ? { tenant: b['tenant'] as { id: string; name: string } } : {}),
          ...(Array.isArray(b['scopes']) ? { scopes: (b['scopes'] as unknown[]).map(String) } : {}),
          ...(b['capabilities'] ? { capabilities: b['capabilities'] as Record<string, boolean> } : {}),
          ...(b['refusal'] ? { refusal: String(b['refusal']) as SimRefusal } : {}),
          ...(Array.isArray(b['connections']) ? { connections: b['connections'] as SimConnectionInput[] } : {}),
          ...(Array.isArray(b['templates']) ? { templates: b['templates'] as SimTemplateInput[] } : {}),
          ...(b['credits'] === null || typeof b['credits'] === 'number' ? { credits: b['credits'] as number | null } : {}),
          ...(Array.isArray(b['automations']) ? { automations: b['automations'] as SimAutomationInput[] } : {}),
        });
      } catch (err) {
        return json(400, { error: err instanceof Error ? err.message : String(err) });
      }
      return json(200, { ok: true });
    }
    if (path === '/_sim/integrations/requests' && method === 'GET') {
      return json(200, { requests: this.integrations.requests });
    }
    // A registered key's MagickVoice account: add a connection or a template, set its credits, fail its next send.
    const scripted = /^\/_sim\/integrations\/(connections|templates|credits|send-failures)$/.exec(path);
    if (scripted && method === 'POST') {
      const b = bodyJson();
      const { apiKey, ...rest } = b;
      try {
        if (scripted[1] === 'connections') return json(200, { connection: this.integrations.addConnection(String(apiKey), rest as SimConnectionInput) });
        if (scripted[1] === 'templates') return json(200, { template: this.integrations.addTemplate(String(apiKey), rest as SimTemplateInput) });
        if (scripted[1] === 'send-failures') {
          this.integrations.account(String(apiKey)).failNextSend(rest['failure'] as SimSendFailure);
          return json(200, { ok: true });
        }
        const credits = rest['credits'];
        if (!(credits === null || (Number.isInteger(credits) && (credits as number) >= 0))) return json(400, { error: 'credits is a whole number or null' });
        this.integrations.account(String(apiKey)).credits = credits as number | null;
        return json(200, { ok: true });
      } catch (err) {
        return json(400, { error: err instanceof Error ? err.message : String(err) });
      }
    }
    if (path === '/_sim/integrations/sends' && method === 'GET') {
      const prefix = url.searchParams.get('keyPrefix');
      return json(200, { sends: this.integrations.sends.filter((s) => !prefix || s.keyPrefix === prefix) });
    }
    const message = /^\/_sim\/integrations\/messages\/([^/]+)(\/status)?$/.exec(path);
    if (message && !message[2] && method === 'GET') {
      const m = this.integrations.message(decodeURIComponent(message[1]!));
      return m ? json(200, { message: m }) : json(404, { error: 'no such message' });
    }
    // An event is delivered to its account's webhook as it is recorded, unless `deliver: false` (or no webhook).
    const deliverNow = async (event: SimEvent | null, b: Record<string, unknown>): Promise<SimDelivery | null> =>
      event !== null && b['deliver'] !== false && this.integrations.hasWebhookFor(event.id) ? this.integrations.deliver(event.id) : null;
    if (message && message[2] && method === 'POST') {
      const b = bodyJson();
      let moved: ReturnType<IntegrationsApiSim['setMessageStatus']>;
      try {
        moved = this.integrations.setMessageStatus(
          decodeURIComponent(message[1]!),
          String(b['status']) as SimMessageStatus,
          b['failure'] === undefined ? undefined : String(b['failure']) as SimMessageFailureCode,
        );
      } catch (err) {
        return json(400, { error: err instanceof Error ? err.message : String(err) });
      }
      return json(200, { ...moved, delivery: await deliverNow(moved.event, b) });
    }
    if (path === '/_sim/integrations/automations' && method === 'POST') {
      const { apiKey, ...rest } = bodyJson();
      try {
        return json(200, { automation: this.integrations.addAutomation(String(apiKey), rest as SimAutomationInput) });
      } catch (err) {
        return json(400, { error: err instanceof Error ? err.message : String(err) });
      }
    }
    const edited = /^\/_sim\/integrations\/automations\/([^/]+)$/.exec(path);
    if (edited && method === 'PATCH') {
      const { apiKey, ...change } = bodyJson();
      try {
        return json(200, { automation: this.integrations.editAutomation(String(apiKey), decodeURIComponent(edited[1]!), change as SimAutomationChange) });
      } catch (err) {
        return json(400, { error: err instanceof Error ? err.message : String(err) });
      }
    }
    if (path === '/_sim/integrations/webhook' && method === 'POST') {
      const b = bodyJson();
      try {
        this.integrations.setWebhook(String(b['apiKey']), b['url'] === null ? null : { url: String(b['url']), secret: String(b['secret']) });
      } catch (err) {
        return json(400, { error: err instanceof Error ? err.message : String(err) });
      }
      return json(200, { ok: true });
    }
    if (path === '/_sim/integrations/runs' && method === 'GET') {
      const prefix = url.searchParams.get('keyPrefix');
      return json(200, { runs: this.integrations.runStarts.filter((r) => !prefix || r.keyPrefix === prefix) });
    }
    const runPath = /^\/_sim\/integrations\/automation-runs\/([^/]+)(\/finish|\/steps)?$/.exec(path);
    if (runPath && !runPath[2] && method === 'GET') {
      const run = this.integrations.run(decodeURIComponent(runPath[1]!));
      return run ? json(200, { run }) : json(404, { error: 'no such run' });
    }
    if (runPath && runPath[2] === '/steps' && method === 'POST') {
      const b = bodyJson();
      try {
        return json(200, {
          run: this.integrations.reportRunSteps(
            decodeURIComponent(runPath[1]!), b['steps'] as SimRunStepChange[], (b['waiting_until'] ?? null) as string | null,
          ),
        });
      } catch (err) {
        return json(400, { error: err instanceof Error ? err.message : String(err) });
      }
    }
    if (runPath && runPath[2] === '/finish' && method === 'POST') {
      const b = bodyJson();
      let finished: ReturnType<IntegrationsApiSim['finishRun']>;
      try {
        finished = this.integrations.finishRun(
          decodeURIComponent(runPath[1]!),
          String(b['status']) as SimRunStatus,
          b['error'] ? b['error'] as { code: string; message: string } : undefined,
          b['steps'] as SimRunStepChange[] | undefined,
        );
      } catch (err) {
        return json(400, { error: err instanceof Error ? err.message : String(err) });
      }
      return json(200, { ...finished, delivery: await deliverNow(finished.event, b) });
    }
    if (path === '/_sim/integrations/events' && method === 'GET') {
      return json(200, { events: this.integrations.events() });
    }
    const deliverPath = /^\/_sim\/integrations\/events\/([^/]+)\/deliver$/.exec(path);
    if (deliverPath && method === 'POST') {
      const tamper = bodyJson()['tamper'];
      if (tamper !== undefined && tamper !== 'body' && tamper !== 'wrong_secret') return json(400, { error: 'tamper is body or wrong_secret' });
      try {
        return json(200, { delivery: await this.integrations.deliver(decodeURIComponent(deliverPath[1]!), tamper as SimTamper | undefined) });
      } catch (err) {
        return json(400, { error: err instanceof Error ? err.message : String(err) });
      }
    }
    if (path === '/_sim/integrations/deliveries' && method === 'GET') {
      return json(200, { deliveries: this.integrations.deliveries });
    }
    const replayPath = /^\/_sim\/integrations\/deliveries\/(\d+)\/replay$/.exec(path);
    if (replayPath && method === 'POST') {
      try {
        return json(200, { delivery: await this.integrations.replay(Number(replayPath[1])) });
      } catch (err) {
        return json(400, { error: err instanceof Error ? err.message : String(err) });
      }
    }
    if (path === '/_sim/carrier/requests' && method === 'GET') {
      return json(200, {
        requests: this.voicelink.carrier.requests.map((r) => ({ route: r.route, status: r.status, body: r.route === 'add_lead' ? r.body : undefined })),
      });
    }
    json(404, { error: `e2e sim: nothing at ${method} ${path}` });
  }
}
