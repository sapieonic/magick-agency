// Twilio's `X-Twilio-Signature` (docs/twilio.md §2.7, TW9): Twilio's own published example, the
// string that is signed, the URL forms Twilio may have signed (an https port and user info
// dropped, the default port added), the rotation grace, and a cross-check against the mock
// carrier's signer, written separately from Twilio's description of the algorithm.
import { describe, it, expect } from 'vitest';
import {
  computeTwilioSignature,
  TWILIO_SIGNATURE_HEADER,
  twilioSignedString,
  twilioSigningUrls,
  verifyTwilioSignature,
} from '../../../../src/telephony/twilio/twilio-signature.js';
import { signTwilioRequest } from '../../../mocks/twilio/index.js';

// Twilio's documented example ("Webhooks security"): not a real account's token.
const DOC_TOKEN = '12345';
const DOC_URL = 'https://example.com/myapp.php?foo=1&bar=2';
const DOC_PARAMS = {
  CallSid: 'CA1234567890ABCDE',
  Caller: '+14158675310',
  Digits: '1234',
  From: '+14158675310',
  To: '+18005551212',
};

const TOKEN = 'c3'.repeat(16);
const OLD_TOKEN = 'd4'.repeat(16);
const URL_BASE = 'https://hooks.example.com/api/v1/webhooks/twilio/webrtc-status/call-1/tok-abc';
const PARAMS = { CallSid: `CA${'1e'.repeat(16)}`, CallStatus: 'ringing', AccountSid: `AC${'0f'.repeat(16)}` };

const req = (url: string, params: Record<string, string>, signature: string | undefined, method: 'GET' | 'POST' = 'POST') => ({
  method, url, params, headers: signature === undefined ? {} : { [TWILIO_SIGNATURE_HEADER]: signature },
});

describe('computeTwilioSignature', () => {
  it("reproduces Twilio's published example", () => {
    expect(computeTwilioSignature(DOC_TOKEN, DOC_URL, DOC_PARAMS)).toBe('L/OH5YylLD5NRKLltdqwSvS0BnU=');
    expect(computeTwilioSignature(DOC_TOKEN, 'https://mycompany.com/myapp.php?foo=1&bar=2', DOC_PARAMS))
      .toBe('GvWf1cFY/Q7PnoempGyD5oXAezc=');
  });

  it('signs the URL as written, query included, then each param sorted by name, name then value with nothing between', () => {
    expect(twilioSignedString('https://a.example/x?q=1', { b: '2', a: '1', B: '3', empty: '' }))
      .toBe('https://a.example/x?q=1B3a1b2empty');
  });

  it('agrees with the mock carrier signer on a plain URL', () => {
    expect(computeTwilioSignature(TOKEN, URL_BASE, PARAMS)).toBe(signTwilioRequest(TOKEN, URL_BASE, PARAMS));
    expect(computeTwilioSignature(DOC_TOKEN, DOC_URL, DOC_PARAMS)).toBe(signTwilioRequest(DOC_TOKEN, DOC_URL, DOC_PARAMS));
  });
});

describe('twilioSigningUrls', () => {
  it('gives the URL as written, without user info, and for https without and with the default port', () => {
    expect(twilioSigningUrls('https://user:pw@hooks.example.com:8443/p?q=1')).toEqual([
      'https://user:pw@hooks.example.com:8443/p?q=1',
      'https://hooks.example.com:8443/p?q=1',
      'https://hooks.example.com/p?q=1',
      'https://hooks.example.com:443/p?q=1',
    ]);
    expect(twilioSigningUrls('http://hooks.example.com:8080/p')).toEqual(['http://hooks.example.com:8080/p']);
  });

  it('keeps host case and path escapes as written (no URL parser)', () => {
    expect(twilioSigningUrls('https://Hooks.Example.com/a%2Fb')).toContain('https://Hooks.Example.com/a%2Fb');
  });

  it('is null for a URL that is not absolute', () => {
    expect(twilioSigningUrls('/relative')).toBeNull();
    expect(twilioSigningUrls('https:///nohost')).toBeNull();
  });
});

describe('verifyTwilioSignature', () => {
  const good = computeTwilioSignature(TOKEN, URL_BASE, PARAMS);

  it('accepts a signature by the current token', () => {
    expect(verifyTwilioSignature([TOKEN], req(URL_BASE, PARAMS, good))).toBe(true);
  });

  it('accepts a signature by a token still in the rotation grace', () => {
    const old = computeTwilioSignature(OLD_TOKEN, URL_BASE, PARAMS);
    expect(verifyTwilioSignature([TOKEN, OLD_TOKEN], req(URL_BASE, PARAMS, old))).toBe(true);
    expect(verifyTwilioSignature([TOKEN], req(URL_BASE, PARAMS, old))).toBe(false);
  });

  it('refuses a wrong token, a changed param, an added param, another URL and a changed query', () => {
    expect(verifyTwilioSignature([TOKEN], req(URL_BASE, PARAMS, computeTwilioSignature('e5'.repeat(16), URL_BASE, PARAMS)))).toBe(false);
    expect(verifyTwilioSignature([TOKEN], req(URL_BASE, { ...PARAMS, CallStatus: 'completed' }, good))).toBe(false);
    expect(verifyTwilioSignature([TOKEN], req(URL_BASE, { ...PARAMS, Extra: '' }, good))).toBe(false);
    expect(verifyTwilioSignature([TOKEN], req(`${URL_BASE}x`, PARAMS, good))).toBe(false);
    const withQuery = `${URL_BASE}?w=1`;
    const q = computeTwilioSignature(TOKEN, withQuery, PARAMS);
    expect(verifyTwilioSignature([TOKEN], req(withQuery, PARAMS, q))).toBe(true);
    expect(verifyTwilioSignature([TOKEN], req(`${URL_BASE}?w=2`, PARAMS, q))).toBe(false);
  });

  it('refuses a missing or empty header, a GET, no tokens, an empty token and a relative URL', () => {
    expect(verifyTwilioSignature([TOKEN], req(URL_BASE, PARAMS, undefined))).toBe(false);
    expect(verifyTwilioSignature([TOKEN], req(URL_BASE, PARAMS, ''))).toBe(false);
    expect(verifyTwilioSignature([TOKEN], req(URL_BASE, PARAMS, good, 'GET'))).toBe(false);
    expect(verifyTwilioSignature([], req(URL_BASE, PARAMS, good))).toBe(false);
    expect(verifyTwilioSignature([''], req(URL_BASE, PARAMS, computeTwilioSignature('', URL_BASE, PARAMS)))).toBe(false);
    expect(verifyTwilioSignature([TOKEN], req('/api/v1/webhooks/twilio/x', PARAMS, good))).toBe(false);
    // A truncated or padded signature is a length mismatch, not a throw.
    expect(verifyTwilioSignature([TOKEN], req(URL_BASE, PARAMS, good.slice(0, -1)))).toBe(false);
    expect(verifyTwilioSignature([TOKEN], req(URL_BASE, PARAMS, `${good}=`))).toBe(false);
  });

  it('reads the header whatever its case', () => {
    expect(verifyTwilioSignature([TOKEN], { method: 'POST', url: URL_BASE, params: PARAMS, headers: { 'X-Twilio-Signature': good } })).toBe(true);
  });

  it('verifies what Twilio signs when our base names a port or user info (the mock drops them, as Twilio does)', () => {
    for (const ours of [
      'https://hooks.example.com:443/api/v1/webhooks/twilio/s/tok',
      'https://hooks.example.com:8443/api/v1/webhooks/twilio/s/tok',
      'https://u:p@hooks.example.com/api/v1/webhooks/twilio/s/tok',
    ]) {
      const signed = signTwilioRequest(TOKEN, ours, PARAMS);
      expect(verifyTwilioSignature([TOKEN], req(ours, PARAMS, signed)), ours).toBe(true);
    }
    // Our base without a port, Twilio's helper signing with `:443`.
    const portless = 'https://hooks.example.com/api/v1/webhooks/twilio/s/tok';
    const with443 = computeTwilioSignature(TOKEN, 'https://hooks.example.com:443/api/v1/webhooks/twilio/s/tok', PARAMS);
    expect(verifyTwilioSignature([TOKEN], req(portless, PARAMS, with443))).toBe(true);
  });
});
