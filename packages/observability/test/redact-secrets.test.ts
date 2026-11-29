import { Writable } from 'node:stream';
import pino from 'pino';
import { describe, expect, it } from 'vitest';
import { REDACT_PATHS, logCensor } from '../src/logger.js';

/**
 * An integration key never reaches a log line (docs/integrations.md MV6): `api_key` and `apiKey`,
 * at the top level, one level down and inside a request body, are fully redacted by the app
 * logger's own redact options.
 */

const KEY = `mvk_live_${'a1'.repeat(20)}`;

function logged(fields: Record<string, unknown>): string {
  let out = '';
  const sink = new Writable({ write(chunk, _enc, done) { out += chunk.toString(); done(); } });
  pino({ redact: { paths: REDACT_PATHS, censor: logCensor } }, sink).info(fields, 'x');
  return out;
}

describe('the logger redacts integration keys', () => {
  it.each([
    ['api_key', { api_key: KEY }],
    ['apiKey', { apiKey: KEY }],
    ['a nested api_key', { link: { api_key: KEY } }],
    ['a request body', { body: { api_key: KEY, note: 'x' } }],
    ['a nested request body', { req: { body: { api_key: KEY } } }],
    ['a body apiKey', { body: { apiKey: KEY } }],
  ])('drops %s', (_what, fields) => {
    const line = logged(fields);
    expect(line).not.toContain(KEY);
    expect(line).not.toContain(KEY.slice(9));
    expect(line).toContain('[REDACTED]');
  });

  it('keeps the fields around it', () => {
    expect(JSON.parse(logged({ body: { api_key: KEY, note: 'kept' } })).body.note).toBe('kept');
  });
});
