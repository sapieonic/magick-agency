import { Writable } from 'node:stream';
import pino from 'pino';
import { describe, expect, it, vi } from 'vitest';

/**
 * A 500 that a database error caused logs the error without its values (SEC110, F27): the error
 * handler's logger is built on the app logger's own serializers and redaction (imported from the
 * package, not re-implemented here), writing to a sink this test reads.
 */
const sink = vi.hoisted(() => ({ out: '' }));
vi.mock('@magick-agency/observability', async () => {
  const real = await vi.importActual<typeof import('@magick-agency/observability/logger')>('@magick-agency/observability/logger');
  const stream = new Writable({ write(chunk, _enc, done) { sink.out += chunk.toString(); done(); } });
  const base = pino({ serializers: real.LOGGER_SERIALIZERS, redact: { paths: real.REDACT_PATHS, censor: real.logCensor } }, stream);
  return { createChildLogger: (bindings: Record<string, unknown>) => base.child(bindings) };
});

import { errorHandler } from '../../../../src/api/middleware/error-handler.middleware.js';

const NUMBER = '+919876543210';

function reply(): any {
  const r = { code: vi.fn(), send: vi.fn() };
  r.code.mockReturnValue(r);
  return r;
}

describe('the error handler logs a database error without its values (SEC110)', () => {
  it('drops detail, where and internalQuery and keeps the code, constraint and table', () => {
    const err = Object.assign(new Error('duplicate key value violates unique constraint "uq_dnc_scope"'), {
      code: '23505',
      detail: `Key (tenant_id, phone_e164)=(t, ${NUMBER}) already exists.`,
      where: `PL/pgSQL function f() line 3 at SQL statement '${NUMBER}'`,
      internalQuery: `SELECT '${NUMBER}'`,
      table: 'dnc_entries',
      constraint: 'uq_dnc_scope',
    });
    sink.out = '';
    errorHandler(err as any, { id: 'r1', method: 'POST', url: '/api/v1/dnc' } as any, reply());
    expect(sink.out).toContain('Internal server error');
    expect(sink.out).not.toContain(NUMBER);
    const logged = JSON.parse(sink.out.trim().split('\n').at(-1)!);
    expect(logged.err).toMatchObject({ code: '23505', constraint: 'uq_dnc_scope', table: 'dnc_entries' });
    expect(logged.err).not.toHaveProperty('detail');
    expect(logged.err).not.toHaveProperty('where');
    expect(logged.err).not.toHaveProperty('internalQuery');
  });
});
