// Twilio's credential spec (docs/twilio.md §2.2, TW4, TW6, TW15, TW17): the fields and their
// schemas, `check`'s verdicts (the account fetch, whose body carries the Auth Token: only its
// `status` is read), `listNumbers` paging through the mock carrier (`next_page_uri` followed only
// to this account's own list), its skips, the page cap, and the service's reserved Account SID.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  twilioNextPageUrl,
  twilioSpec,
  TWILIO_API_BASE,
  TWILIO_NUMBERS_MAX_PAGES,
  TWILIO_NUMBERS_PAGE_SIZE,
} from '../../../../src/telephony/twilio/twilio.credential-spec.js';
import { findCredentialSpec } from '../../../../src/telephony/credentials/credential-specs.js';
import type { FetchLike } from '../../../../src/telephony/credentials/credential-specs.js';
import { MockTwilioCarrier } from '../../../mocks/twilio/index.js';

const SID = `AC${'0f'.repeat(16)}`;
const OTHER = `AC${'9a'.repeat(16)}`;
const TOKEN = 'c3'.repeat(16);
const pub = (sid = SID) => ({ account_sid: sid });
const sec = (token = TOKEN) => ({ auth_token: token });

const fixed = (status: number, body: unknown): FetchLike => vi.fn(async () => ({
  status, json: async () => body, text: async () => JSON.stringify(body),
})) as unknown as FetchLike;

describe('twilioSpec fields and schemas', () => {
  it('is registered under twilio, with a public Account SID and a secret Auth Token', () => {
    expect(findCredentialSpec('twilio')).toBe(twilioSpec);
    expect(twilioSpec.fields.map((f) => [f.key, f.label, f.secret])).toEqual([
      ['account_sid', 'Account SID', false],
      ['auth_token', 'Auth Token', true],
    ]);
    expect(twilioSpec.accountRef(pub())).toBe(SID);
    expect(twilioSpec.hintSource(sec())).toBe(TOKEN);
  });

  it('trims, and accepts only an Account SID and a 32-hex Auth Token, nothing else', () => {
    expect(twilioSpec.publicSchema.parse({ account_sid: ` ${SID} ` })).toEqual(pub());
    expect(twilioSpec.secretSchema.parse({ auth_token: ` ${TOKEN}\n` })).toEqual(sec());
    for (const bad of ['', 'AC123', `SK${'0f'.repeat(16)}`, `${SID}0`, SID.toUpperCase().replace(/^AC/, 'AC')]) {
      expect(twilioSpec.publicSchema.safeParse({ account_sid: bad }).success, bad).toBe(false);
    }
    expect(twilioSpec.publicSchema.safeParse({ account_sid: SID, extra: 'x' }).success).toBe(false);
    for (const bad of ['', 'x'.repeat(32), `${TOKEN}0`, TOKEN.slice(1)]) {
      expect(twilioSpec.secretSchema.safeParse({ auth_token: bad }).success, bad).toBe(false);
    }
    expect(twilioSpec.secretSchema.safeParse({ auth_token: TOKEN, api_key: 'x' }).success).toBe(false);
  });
});

describe('twilioSpec.check', () => {
  it('GETs the account on the fixed host, Basic auth, redirects refused, with a timeout', async () => {
    const f = fixed(200, { sid: SID, status: 'active', auth_token: TOKEN });
    expect(await twilioSpec.check!(pub(), sec(), { fetch: f })).toEqual({ result: 'ok' });
    const [url, init] = (f as unknown as { mock: { calls: Array<[string, RequestInit]> } }).mock.calls[0]!;
    expect(url).toBe(`${TWILIO_API_BASE}/2010-04-01/Accounts/${SID}.json`);
    expect(init.method).toBe('GET');
    expect(init.redirect).toBe('error');
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect((init.headers as Record<string, string>)['Authorization']).toBe(`Basic ${Buffer.from(`${SID}:${TOKEN}`).toString('base64')}`);
  });

  it.each([
    ['suspended', 200, { status: 'suspended' }, 'rejected'],
    ['closed', 200, { status: 'closed' }, 'rejected'],
    ['401', 401, { code: 20003 }, 'rejected'],
    ['403', 403, { code: 20403 }, 'rejected'],
    ['404', 404, { code: 20404 }, 'rejected'],
    ['500', 500, {}, 'unreachable'],
    ['429', 429, {}, 'unreachable'],
    ['no status', 200, { sid: SID }, 'unreachable'],
    ['an odd status', 200, { status: 'pending' }, 'unreachable'],
    ['a body that is not an object', 200, null, 'unreachable'],
  ] as const)('%s → %s', async (_name, status, body, result) => {
    expect((await twilioSpec.check!(pub(), sec(), { fetch: fixed(status, body) })).result).toBe(result);
  });

  it('a network failure and a timeout are unreachable; a malformed SID is rejected unsent', async () => {
    const thrown = (err: Error): FetchLike => (async () => { throw err; }) as unknown as FetchLike;
    expect(await twilioSpec.check!(pub(), sec(), { fetch: thrown(new TypeError('fetch failed')) }))
      .toEqual({ result: 'unreachable', reason: 'Twilio could not be reached' });
    expect(await twilioSpec.check!(pub(), sec(), { fetch: thrown(Object.assign(new Error('t'), { name: 'TimeoutError' })) }))
      .toEqual({ result: 'unreachable', reason: 'Twilio did not answer in time' });
    const f = fixed(200, { status: 'active' });
    expect((await twilioSpec.check!(pub('AC/../x'), sec(), { fetch: f })).result).toBe('rejected');
    expect(f).not.toHaveBeenCalled();
  });
});

describe('twilioNextPageUrl', () => {
  const list = `/2010-04-01/Accounts/${SID}/IncomingPhoneNumbers.json`;

  it("follows this account's own list, keeping the page token", () => {
    expect(twilioNextPageUrl(`${list}?PageSize=100&Page=1&PageToken=PA1`, SID, 'IncomingPhoneNumbers.json'))
      .toBe(`${TWILIO_API_BASE}${list}?PageSize=100&Page=1&PageToken=PA1`);
  });

  it.each([
    ['another account', `/2010-04-01/Accounts/${OTHER}/IncomingPhoneNumbers.json?Page=1`],
    ['another resource', `/2010-04-01/Accounts/${SID}/Calls.json?Page=1`],
    ['a sub-resource', `/2010-04-01/Accounts/${SID}/IncomingPhoneNumbers/PN1.json`],
    ['dot segments to another account', `/2010-04-01/Accounts/${SID}/../${OTHER}/IncomingPhoneNumbers.json`],
    ['an absolute URL', `https://evil.example${list}`],
    ['an absolute URL on Twilio', `${TWILIO_API_BASE}${list}`],
    ['a protocol-relative URL', `//evil.example${list}`],
    ['a fragment', `${list}#x`],
    ['another API version', `/2008-08-01/Accounts/${SID}/IncomingPhoneNumbers.json`],
    ['not a string', 42],
    ['empty', ''],
  ])('refuses %s', (_name, next) => {
    expect(twilioNextPageUrl(next, SID, 'IncomingPhoneNumbers.json')).toBeNull();
  });

  it('allows nothing for a malformed account', () => {
    expect(twilioNextPageUrl(list, 'AC1', 'IncomingPhoneNumbers.json')).toBeNull();
  });
});

describe('twilioSpec.listNumbers through the mock carrier', () => {
  const carrier = new MockTwilioCarrier();
  const fetchVia = carrier.fetch as unknown as FetchLike;
  let sid = '';
  let token = '';

  beforeAll(async () => {
    await carrier.start();
    sid = carrier.accountSid;
    token = carrier.authToken;
    // 230 numbers: three pages of 100. A few to skip.
    for (let i = 0; i < 226; i++) {
      carrier.addNumber(sid, { phoneNumber: `+1415555${String(1000 + i).padStart(4, '0')}`, friendlyName: ` Line ${i} ` });
    }
    carrier.addNumber(sid, { phoneNumber: '+14155559990', voice: false });
    carrier.addNumber(sid, { phoneNumber: '+14155559991', accountSid: OTHER });
    carrier.addNumber(sid, { phoneNumber: 'anonymous', friendlyName: 'bad' });
    carrier.addNumber(sid, { phoneNumber: '+919812345678', friendlyName: '' });
  });
  afterAll(async () => { await carrier.stop(); });

  it('pages with PageSize=100 following next_page_uri, keeps voice numbers of this account, skips the rest', async () => {
    carrier.reset();
    const res = await twilioSpec.listNumbers!({ account_sid: sid }, { auth_token: token }, { fetch: fetchVia });
    expect(res.result).toBe('ok');
    if (res.result !== 'ok') return;
    expect(res.listed).toBe(230);
    expect(res.numbers).toHaveLength(227);
    expect(res.numbers[0]).toEqual({ phone_number: '+14155551000', label: 'Line 0' });
    expect(res.numbers.at(-1)).toEqual({ phone_number: '+919812345678', label: null });
    expect(res.skipped).toEqual([
      { number: '+14155559990', reason: 'not_voice' },
      { number: '+14155559991', reason: 'other_account' },
      { number: 'anonymous', reason: 'invalid_number' },
    ]);
    const pages = carrier.requestsTo('list_numbers');
    expect(pages).toHaveLength(3);
    expect(pages.every((p) => p.status === 200 && p.authorized && p.authUser === sid)).toBe(true);
    expect(new URLSearchParams(pages[0]!.query).get('PageSize')).toBe(String(TWILIO_NUMBERS_PAGE_SIZE));
    expect(new URLSearchParams(pages[2]!.query).get('Page')).toBe('2');
    expect(carrier.offHost).toEqual([]);
  });

  it("a next_page_uri naming another account ends the sync unreachable, and is never followed", async () => {
    carrier.reset();
    carrier.injectFault('list_numbers', {
      kind: 'rewrite',
      edit: (b) => ({ ...b, next_page_uri: String(b['next_page_uri']).replace(sid, OTHER) }),
    });
    const res = await twilioSpec.listNumbers!({ account_sid: sid }, { auth_token: token }, { fetch: fetchVia });
    expect(res).toEqual({ result: 'unreachable', reason: 'Twilio sent a next page that is not this account’s number list' });
    expect(carrier.requestsTo('list_numbers')).toHaveLength(1);
    expect(carrier.requests).toHaveLength(1);
  });

  it('a next_page_uri on another host is never followed', async () => {
    carrier.reset();
    carrier.injectFault('list_numbers', {
      kind: 'rewrite',
      edit: (b) => ({ ...b, next_page_uri: `https://evil.example${String(b['next_page_uri'])}` }),
    });
    const res = await twilioSpec.listNumbers!({ account_sid: sid }, { auth_token: token }, { fetch: fetchVia });
    expect(res.result).toBe('unreachable');
    expect(carrier.offHost).toEqual([]);
    expect(carrier.requests).toHaveLength(1);
  });

  it('a wrong token is rejected; an injected 5xx and a malformed page are unreachable', async () => {
    carrier.reset();
    expect((await twilioSpec.listNumbers!({ account_sid: sid }, { auth_token: 'e5'.repeat(16) }, { fetch: fetchVia })).result).toBe('rejected');
    carrier.injectFault('list_numbers', { kind: 'status', status: 503 });
    expect((await twilioSpec.listNumbers!({ account_sid: sid }, { auth_token: token }, { fetch: fetchVia })).result).toBe('unreachable');
    carrier.injectFault('list_numbers', { kind: 'malformed' });
    expect((await twilioSpec.listNumbers!({ account_sid: sid }, { auth_token: token }, { fetch: fetchVia })).result).toBe('unreachable');
  });

  it('check against the mock: active is ok, suspended is rejected, a wrong token is rejected', async () => {
    expect(await twilioSpec.check!({ account_sid: sid }, { auth_token: token }, { fetch: fetchVia })).toEqual({ result: 'ok' });
    expect((await twilioSpec.check!({ account_sid: sid }, { auth_token: 'e5'.repeat(16) }, { fetch: fetchVia })).result).toBe('rejected');
    carrier.account().status = 'suspended';
    try {
      expect(await twilioSpec.check!({ account_sid: sid }, { auth_token: token }, { fetch: fetchVia }))
        .toEqual({ result: 'rejected', reason: 'The Twilio account is suspended' });
    } finally {
      carrier.account().status = 'active';
    }
  });
});

describe('twilioSpec.listNumbers page cap', () => {
  it(`refuses an account with more than ${TWILIO_NUMBERS_MAX_PAGES} pages (too_many), not a half sync`, async () => {
    let page = 0;
    const f = vi.fn(async (url: string) => {
      page++;
      const next = `/2010-04-01/Accounts/${SID}/IncomingPhoneNumbers.json?PageSize=100&Page=${page}&PageToken=PA${page}`;
      expect(url.startsWith(`${TWILIO_API_BASE}/2010-04-01/Accounts/${SID}/IncomingPhoneNumbers.json?`)).toBe(true);
      return { status: 200, json: async () => ({ incoming_phone_numbers: [], next_page_uri: next }) };
    }) as unknown as FetchLike;
    const res = await twilioSpec.listNumbers!(pub(), sec(), { fetch: f });
    expect(res.result).toBe('too_many');
    expect(f).toHaveBeenCalledTimes(TWILIO_NUMBERS_MAX_PAGES);
  });

  it('a page with no list is unreachable', async () => {
    expect((await twilioSpec.listNumbers!(pub(), sec(), { fetch: fixed(200, { next_page_uri: null }) })).result).toBe('unreachable');
  });
});

describe('twilioSpec.reservedAccountRefs (TW6, CR3)', () => {
  it("reserves the service's own Account SID when configured, nothing otherwise", () => {
    const t = (twilio: unknown) => ({ twilio }) as never;
    expect(twilioSpec.reservedAccountRefs!(t({ accountSid: SID, authToken: TOKEN }))).toEqual([SID]);
    expect(twilioSpec.reservedAccountRefs!(t({ accountSid: '', authToken: '' }))).toEqual([]);
    expect(twilioSpec.reservedAccountRefs!(t(undefined))).toEqual([]);
  });
});
