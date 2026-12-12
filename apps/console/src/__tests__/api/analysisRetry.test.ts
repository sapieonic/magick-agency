import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * Retrying a call's summary (`docs/call-log.md` §11) as the console calls it: the three paths, the
 * bulk body, and the sentence each refusal becomes. Through the real `apiFetch`, so the server's
 * refusal bodies reach the copy as the pages get them.
 */

const mocks = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.stubGlobal('fetch', mocks.fetch);
vi.mock('firebase/auth', () => ({ getAuth: () => ({ currentUser: null, signOut: vi.fn() }) }));

import {
  analysisRetryErrorMessage,
  bulkRetryErrorMessage,
  getAnalysisFailures,
  retryCallAnalysis,
  retryFailedAnalyses,
} from '../../api/analysisRetry';
import { AGENCY_ANALYSIS_RETRY_ERROR_CODES } from '@magick-agency/contracts/api/agency/analysis-retry';

function respond(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: 'x',
    headers: new Headers({ 'content-type': 'application/json' }),
    json: async () => body,
  } as unknown as Response;
}

function lastRequest() {
  const [url, init] = mocks.fetch.mock.calls[mocks.fetch.mock.calls.length - 1]! as [string, RequestInit];
  return { url, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(init.body as string) : undefined };
}

beforeEach(() => {
  mocks.fetch.mockReset();
});

describe('the paths', () => {
  it('one call: POST its retry, the id escaped', async () => {
    mocks.fetch.mockResolvedValue(respond(202, { call_id: 'c-1', analysis_status: 'pending' }));
    expect(await retryCallAnalysis('c-1', 't-1', 'a-1')).toEqual({ call_id: 'c-1', analysis_status: 'pending' });
    expect(lastRequest()).toMatchObject({ url: '/proxy/agency/calls/c-1/retry-analysis', method: 'POST' });
    await retryCallAnalysis('a/b', 't-1', 'a-1');
    expect(lastRequest().url).toBe('/proxy/agency/calls/a%2Fb/retry-analysis');
  });

  it('the count, the account’s or one campaign’s', async () => {
    mocks.fetch.mockResolvedValue(respond(200, { campaign_id: null, retryable: 4, days: 30 }));
    await getAnalysisFailures(null, 't-1', 'a-1');
    expect(lastRequest()).toMatchObject({ url: '/proxy/agency/calls/analysis-failures', method: 'GET' });
    await getAnalysisFailures('camp-1', 't-1', 'a-1');
    expect(lastRequest().url).toBe('/proxy/agency/calls/analysis-failures?campaign_id=camp-1');
  });

  it('the bulk retry sends the campaign, or nothing for the whole account', async () => {
    mocks.fetch.mockResolvedValue(respond(202, { campaign_id: null, requeued: 1, remaining: 0 }));
    await retryFailedAnalyses(null, 't-1', 'a-1');
    expect(lastRequest()).toMatchObject({ url: '/proxy/agency/calls/analysis-failures/retry', method: 'POST', body: {} });
    await retryFailedAnalyses('camp-1', 't-1', 'a-1');
    expect(lastRequest().body).toEqual({ campaign_id: 'camp-1' });
  });
});

describe('what a refusal says', () => {
  it('one call: every refusal code has its own sentence, thrown as the error the call card shows', async () => {
    const seen = new Set<string>();
    for (const code of AGENCY_ANALYSIS_RETRY_ERROR_CODES) {
      mocks.fetch.mockResolvedValue(respond(code === 'analysis_unavailable' ? 503 : 409, { code, message: 'server words' }));
      const err = (await retryCallAnalysis('c-1', 't-1', 'a-1').catch((e: unknown) => e)) as Error;
      expect(err).toBeInstanceOf(Error);
      expect(err.message).not.toBe('server words');
      seen.add(err.message);
    }
    expect(seen.size).toBe(AGENCY_ANALYSIS_RETRY_ERROR_CODES.length);
    mocks.fetch.mockResolvedValue(respond(409, { code: 'analysis_no_recording' }));
    await expect(retryCallAnalysis('c-1')).rejects.toThrow('This call has no recording, so it cannot be summarised.');
  });

  it('one call: the dialler switched off, a permission refusal and anything else', () => {
    expect(analysisRetryErrorMessage({ statusCode: 403, details: { code: 'feature_disabled' } })).toBe('The dialler is switched off for this account.');
    expect(analysisRetryErrorMessage({ statusCode: 403, details: { code: 'forbidden' } })).toBe('Only a supervisor can retry a summary.');
    expect(analysisRetryErrorMessage(new Error('network'))).toBe('The summary could not be retried. Try again in a moment.');
  });

  it('many: the gates’ sentences, a campaign not found, a permission refusal and anything else', async () => {
    mocks.fetch.mockResolvedValue(respond(403, { code: 'capability_disabled' }));
    const refused = await retryFailedAnalyses(null, 't-1', 'a-1').catch((e: unknown) => e);
    expect(bulkRetryErrorMessage(refused)).toBe('Call summaries are switched off in this account’s settings.');
    mocks.fetch.mockResolvedValue(respond(404, { code: 'campaign_not_found' }));
    const missing = await retryFailedAnalyses('camp-x', 't-1', 'a-1').catch((e: unknown) => e);
    expect(bulkRetryErrorMessage(missing)).toBe('This campaign could not be found.');
    expect(bulkRetryErrorMessage({ statusCode: 403, details: { code: 'feature_disabled' } })).toBe('The dialler is switched off for this account.');
    expect(bulkRetryErrorMessage({ statusCode: 403, details: { code: 'forbidden' } })).toBe('Only a supervisor can retry summaries.');
    expect(bulkRetryErrorMessage(new Error('network'))).toBe('The summaries could not be retried. Try again in a moment.');
  });
});
