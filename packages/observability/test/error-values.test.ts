import { Writable } from 'node:stream';
import pino from 'pino';
import { describe, expect, it } from 'vitest';
import { LOGGER_SERIALIZERS, REDACT_PATHS, logCensor, serializeError } from '../src/logger.js';

/**
 * A database error's values never reach a log line (SEC110, F27). A pg `DatabaseError` carries the
 * failing row in `detail` ("Key (tenant_id, phone_e164)=(…, +91…) already exists"); the app logger's
 * error serializer drops it, with `where`, `internalQuery` and `parameters`, and keeps what names
 * the failure: the code, the constraint, the table.
 */

const NUMBER = '+919876543210';

/** An error shaped as `pg`'s `DatabaseError` is: its fields are own enumerable properties. */
function pgUniqueViolation(): Error {
  const err = new Error('duplicate key value violates unique constraint "uq_dnc_scope"') as Error & Record<string, unknown>;
  err.name = 'error';
  Object.assign(err, {
    severity: 'ERROR',
    code: '23505',
    detail: `Key (tenant_id, phone_e164)=(7c3a…, ${NUMBER}) already exists.`,
    where: `SQL statement "INSERT INTO dnc_entries VALUES ('${NUMBER}')"`,
    internalQuery: `SELECT 1 FROM dnc_entries WHERE phone_e164 = '${NUMBER}'`,
    parameters: [NUMBER],
    schema: 'public',
    table: 'dnc_entries',
    constraint: 'uq_dnc_scope',
    routine: '_bt_check_unique',
  });
  return err;
}

function logged(write: (log: pino.Logger) => void): string {
  let out = '';
  const sink = new Writable({ write(chunk, _enc, done) { out += chunk.toString(); done(); } });
  write(pino({ serializers: LOGGER_SERIALIZERS, redact: { paths: REDACT_PATHS, censor: logCensor } }, sink));
  return out;
}

describe('the app logger drops a database error\'s values (SEC110)', () => {
  it.each([
    ['{ err }', (log: pino.Logger) => log.error({ err: pgUniqueViolation() }, 'failed')],
    ['a bare error', (log: pino.Logger) => log.error(pgUniqueViolation(), 'failed')],
    ['{ error }', (log: pino.Logger) => log.warn({ error: pgUniqueViolation() }, 'failed')],
    ['a cause', (log: pino.Logger) => log.error({ err: new Error('wrapped', { cause: pgUniqueViolation() }) }, 'failed')],
    ['an aggregate', (log: pino.Logger) => log.error({ err: new AggregateError([pgUniqueViolation()], 'both failed') }, 'failed')],
  ])('%s: no detail, where, internalQuery or parameters, and never the number', (_what, write) => {
    const line = logged(write);
    expect(line).not.toContain(NUMBER);
    expect(line).not.toContain('"detail"');
    expect(line).not.toContain('"where"');
    expect(line).not.toContain('"internalQuery"');
    expect(line).not.toContain('"parameters"');
  });

  it('keeps the code, the constraint, the table and the message', () => {
    const err = JSON.parse(logged((log) => log.error({ err: pgUniqueViolation() }, 'failed'))).err;
    expect(err).toMatchObject({
      code: '23505', constraint: 'uq_dnc_scope', table: 'dnc_entries', schema: 'public',
      routine: '_bt_check_unique', severity: 'ERROR',
      message: 'duplicate key value violates unique constraint "uq_dnc_scope"',
    });
    expect(typeof err.stack).toBe('string');
  });

  it('strips the same fields from a plain object filed under err', () => {
    expect(serializeError({ code: '23505', detail: NUMBER, table: 't' })).toEqual({ code: '23505', table: 't' });
  });

  it('leaves an error with none of them as pino serializes it', () => {
    const err = new Error('plain');
    expect(JSON.stringify(serializeError(err))).toBe(JSON.stringify(pino.stdSerializers.err(err)));
  });
});
