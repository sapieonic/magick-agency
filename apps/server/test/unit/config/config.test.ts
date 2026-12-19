import { describe, expect, it } from 'vitest';
import { parseConfig } from '../../../src/config/load.js';
import { DEFAULT_BRAND_ACCENT } from '../../../src/notifications/templates/invite-email.layout.js';

const valid = {
  DATABASE_URL: 'postgresql://u:p@localhost:5436/magick_agency',
  REDIS_URL: 'redis://localhost:6383/0',
};

describe('parseConfig', () => {
  it('parses a minimal environment with agency defaults', () => {
    const result = parseConfig(valid);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.config.server.port).toBe(3021);
    expect(result.config.db.url).toBe(valid.DATABASE_URL);
  });

  // SEC129: the migration step's own role; unset means DATABASE_URL, as before.
  it('db.migrationUrl: optional, blank is unset, and refuses TLS parameters like DATABASE_URL', () => {
    const migrationUrl = (env: Record<string, string>) => {
      const result = parseConfig({ ...valid, ...env });
      return result.ok ? result.config.db.migrationUrl : null;
    };
    expect(migrationUrl({})).toBeUndefined();
    expect(migrationUrl({ DATABASE_MIGRATION_URL: '  ' })).toBeUndefined();
    expect(migrationUrl({ DATABASE_MIGRATION_URL: 'postgresql://owner:p@localhost:5436/magick_agency' }))
      .toBe('postgresql://owner:p@localhost:5436/magick_agency');
    expect(migrationUrl({ DATABASE_MIGRATION_URL: 'postgresql://owner:p@localhost:5436/magick_agency?sslmode=disable' })).toBeNull();
    expect(migrationUrl({ DATABASE_MIGRATION_URL: 'not a url' })).toBeNull();
  });

  it('brand.accent: the mails\' one default (Newsprint\'s Klein blue) unless PLATFORM_BRAND_ACCENT is set', () => {
    const accent = (env: Record<string, string>) => {
      const result = parseConfig({ ...valid, ...env });
      return result.ok ? result.config.brand.accent : null;
    };
    expect(accent({})).toBe(DEFAULT_BRAND_ACCENT);
    expect(DEFAULT_BRAND_ACCENT).toBe('#1f3bd6');
    expect(accent({ PLATFORM_BRAND_ACCENT: '#0a7e3d' })).toBe('#0a7e3d');
    expect(accent({ PLATFORM_BRAND_ACCENT: 'purple' })).toBeNull();
  });

  it('agency.insightsRollup: 15 s and 200 buckets by default, read from the env, bounded', () => {
    const rollup = (env: Record<string, string>) => {
      const result = parseConfig({ ...valid, ...env });
      return result.ok ? result.config.agency.insightsRollup : null;
    };
    expect(rollup({})).toEqual({ intervalMs: 15_000, batchSize: 200 });
    expect(rollup({ AGENCY_INSIGHTS_ROLLUP_INTERVAL_MS: '30000', AGENCY_INSIGHTS_ROLLUP_BATCH_SIZE: '50' }))
      .toEqual({ intervalMs: 30_000, batchSize: 50 });
    expect(rollup({ AGENCY_INSIGHTS_ROLLUP_INTERVAL_MS: '10' })).toBeNull();
    expect(rollup({ AGENCY_INSIGHTS_ROLLUP_BATCH_SIZE: '0' })).toBeNull();
    expect(rollup({ AGENCY_INSIGHTS_ROLLUP_BATCH_SIZE: 'many' })).toBeNull();
  });

  it('agency.awayRingMaxMs (Mode B, IQ67): 4 h by default, read from the env, 1 min to 24 h', () => {
    const maxAge = (env: Record<string, string>) => {
      const result = parseConfig({ ...valid, ...env });
      return result.ok ? result.config.agency.awayRingMaxMs : null;
    };
    expect(maxAge({})).toBe(4 * 60 * 60 * 1000);
    expect(maxAge({ AGENCY_AWAY_RING_MAX_MS: '7200000' })).toBe(7_200_000);
    expect(maxAge({ AGENCY_AWAY_RING_MAX_MS: '59999' })).toBeNull();
    expect(maxAge({ AGENCY_AWAY_RING_MAX_MS: String(24 * 3_600_000 + 1) })).toBeNull();
    expect(maxAge({ AGENCY_AWAY_RING_MAX_MS: 'forever' })).toBeNull();
  });

  it('agency.customerHistory: 30 a minute, 30 minutes, 10,000 rows by default, read from the env, bounded', () => {
    const history = (env: Record<string, string>) => {
      const result = parseConfig({ ...valid, ...env });
      return result.ok ? result.config.agency.customerHistory : null;
    };
    expect(history({})).toEqual({ searchesPerMinute: 30, searchTtlMinutes: 30, exportMaxRows: 10_000 });
    expect(history({
      AGENCY_CUSTOMER_SEARCH_PER_MINUTE: '5',
      AGENCY_CUSTOMER_SEARCH_TTL_MINUTES: '10',
      AGENCY_CUSTOMER_EXPORT_MAX_ROWS: '500',
    })).toEqual({ searchesPerMinute: 5, searchTtlMinutes: 10, exportMaxRows: 500 });
    expect(history({ AGENCY_CUSTOMER_SEARCH_PER_MINUTE: '0' })).toBeNull();
    expect(history({ AGENCY_CUSTOMER_SEARCH_TTL_MINUTES: '100000' })).toBeNull();
    expect(history({ AGENCY_CUSTOMER_EXPORT_MAX_ROWS: 'all' })).toBeNull();
  });

  it('agency.listen (docs/listening.md "Config"): the caps, re-check, token and fault budget by default, read from the env, bounded', () => {
    const listen = (env: Record<string, string>) => {
      const result = parseConfig({ ...valid, ...env });
      return result.ok ? result.config.agency.listen : null;
    };
    expect(listen({})).toEqual({
      maxPerCall: 2, maxPerProcess: 20, maxPerUser: 1, recheckMs: 30_000, tokenTtlMs: 60_000, faultBudget: 50,
    });
    expect(listen({
      AGENCY_LISTEN_MAX_PER_CALL: '5',
      AGENCY_LISTEN_MAX_PER_PROCESS: '40',
      AGENCY_LISTEN_MAX_PER_USER: '2',
      AGENCY_LISTEN_RECHECK_MS: '10000',
      AGENCY_LISTEN_TOKEN_TTL_MS: '30000',
      AGENCY_LISTEN_FAULT_BUDGET: '100',
    })).toEqual({ maxPerCall: 5, maxPerProcess: 40, maxPerUser: 2, recheckMs: 10_000, tokenTtlMs: 30_000, faultBudget: 100 });
    // Two listeners per call by default, at most five (LS5).
    expect(listen({ AGENCY_LISTEN_MAX_PER_CALL: '1' })?.maxPerCall).toBe(1);
    expect(listen({ AGENCY_LISTEN_MAX_PER_CALL: '0' })).toBeNull();
    expect(listen({ AGENCY_LISTEN_MAX_PER_CALL: '6' })).toBeNull();
    expect(listen({ AGENCY_LISTEN_MAX_PER_CALL: '2.5' })).toBeNull();
    expect(listen({ AGENCY_LISTEN_MAX_PER_PROCESS: '0' })).toBeNull();
    expect(listen({ AGENCY_LISTEN_MAX_PER_PROCESS: '201' })).toBeNull();
    expect(listen({ AGENCY_LISTEN_MAX_PER_USER: '0' })).toBeNull();
    expect(listen({ AGENCY_LISTEN_MAX_PER_USER: '6' })).toBeNull();
    expect(listen({ AGENCY_LISTEN_RECHECK_MS: '4999' })).toBeNull();
    expect(listen({ AGENCY_LISTEN_RECHECK_MS: '300001' })).toBeNull();
    expect(listen({ AGENCY_LISTEN_TOKEN_TTL_MS: '4999' })).toBeNull();
    expect(listen({ AGENCY_LISTEN_TOKEN_TTL_MS: 'forever' })).toBeNull();
    expect(listen({ AGENCY_LISTEN_FAULT_BUDGET: '0' })).toBeNull();
    expect(listen({ AGENCY_LISTEN_FAULT_BUDGET: '1001' })).toBeNull();
  });

  it('agency.campaignStatsCacheMs: 2 s by default, read from the env, 0 allowed, at most the 10 s poll', () => {
    const ttl = (env: Record<string, string>) => {
      const result = parseConfig({ ...valid, ...env });
      return result.ok ? result.config.agency.campaignStatsCacheMs : null;
    };
    expect(ttl({})).toBe(2_000);
    expect(ttl({ AGENCY_CAMPAIGN_STATS_CACHE_MS: '500' })).toBe(500);
    // 0: a read in flight is still shared, a settled one never served.
    expect(ttl({ AGENCY_CAMPAIGN_STATS_CACHE_MS: '0' })).toBe(0);
    // Blank is unset, not 0 (`z.coerce` alone would read '' as 0 and turn the sharing off).
    expect(ttl({ AGENCY_CAMPAIGN_STATS_CACHE_MS: '' })).toBe(2_000);
    expect(ttl({ AGENCY_CAMPAIGN_STATS_CACHE_MS: '  ' })).toBe(2_000);
    expect(ttl({ AGENCY_CAMPAIGN_STATS_CACHE_MS: '10000' })).toBe(10_000);
    expect(ttl({ AGENCY_CAMPAIGN_STATS_CACHE_MS: '10001' })).toBeNull();
    expect(ttl({ AGENCY_CAMPAIGN_STATS_CACHE_MS: '-1' })).toBeNull();
    expect(ttl({ AGENCY_CAMPAIGN_STATS_CACHE_MS: '1.5' })).toBeNull();
    expect(ttl({ AGENCY_CAMPAIGN_STATS_CACHE_MS: 'forever' })).toBeNull();
  });

  it('s3: the static key is optional, both or neither (SEC125: without one, the instance role)', () => {
    const s3 = (env: Record<string, string>) => {
      const result = parseConfig({ ...valid, S3_AUDIO_BUCKET: 'magick-agency-dev-media', ...env });
      return result.ok ? result.config.s3 : result.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
    };
    // Today's deployments: a static key, used as written.
    expect(s3({ AWS_ACCESS_KEY_ID: 'AKIAEXAMPLE', AWS_SECRET_ACCESS_KEY: 'secret' })).toEqual({
      audioBucket: 'magick-agency-dev-media', region: 'ap-south-1', accessKeyId: 'AKIAEXAMPLE', secretAccessKey: 'secret',
    });
    // No key (or a blank one): the default chain.
    for (const env of [{}, { AWS_ACCESS_KEY_ID: '', AWS_SECRET_ACCESS_KEY: ' ' }] as Array<Record<string, string>>) {
      expect(s3(env)).toEqual({ audioBucket: 'magick-agency-dev-media', region: 'ap-south-1', accessKeyId: undefined, secretAccessKey: undefined });
    }
    // Half a key is a mistake, not a choice: refused, naming the missing half.
    const both = 'set both AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY (a static key), or neither (the default '
      + 'credential chain: the instance role on the EC2 VM)';
    expect(s3({ AWS_ACCESS_KEY_ID: 'AKIAEXAMPLE' })).toEqual([`s3.secretAccessKey: ${both}`]);
    expect(s3({ AWS_SECRET_ACCESS_KEY: 'secret' })).toEqual([`s3.accessKeyId: ${both}`]);
  });

  describe('agency.reports (docs/reports.md "Config")', () => {
    const reports = (env: Record<string, string>) => {
      const result = parseConfig({ ...valid, ...env });
      return result.ok ? result.config.agency.reports : null;
    };
    const messages = (env: Record<string, string>) => {
      const result = parseConfig({ ...valid, ...env });
      return result.ok ? [] : result.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
    };
    const SQS = {
      AGENCY_REPORTS_RENDERER: 'sqs',
      AGENCY_REPORTS_SQS_QUEUE_URL: 'https://sqs.ap-south-1.amazonaws.com/123456789012/report-jobs',
      AGENCY_REPORTS_CALLBACK_BASE_URL: 'https://api.example.com/',
      AGENCY_REPORTS_CALLBACK_SECRET: 'x'.repeat(32),
      S3_AUDIO_BUCKET: 'magick-agency-dev-media',
      AWS_ACCESS_KEY_ID: 'AKIAEXAMPLE',
      AWS_SECRET_ACCESS_KEY: 'secret',
    };

    it('defaults: inline, 100,000 rows, 2 s, 60 s, 15 min, 3 attempts, 90 days, 5 pending, 3 a minute', () => {
      expect(reports({})).toEqual({
        renderer: 'inline',
        sqsQueueUrl: undefined,
        callbackBaseUrl: undefined,
        callbackSecret: undefined,
        callbackSecretPrevious: undefined,
        chromePath: undefined,
        maxDetailRows: 100_000,
        assemblerIntervalMs: 2_000,
        tickIntervalMs: 60_000,
        renderTimeoutMs: 900_000,
        maxAttempts: 3,
        retentionDays: 90,
        tenantPendingLimit: 5,
        userPerMinute: 3,
      });
    });

    it('reads every key from the env, numbers coerced, an empty renderer is the default', () => {
      expect(reports({
        AGENCY_REPORTS_RENDERER: '',
        AGENCY_REPORTS_CHROME_PATH: '/usr/bin/chromium',
        AGENCY_REPORTS_MAX_DETAIL_ROWS: '5000',
        AGENCY_REPORTS_ASSEMBLER_INTERVAL_MS: '500',
        AGENCY_REPORTS_TICK_INTERVAL_MS: '30000',
        AGENCY_REPORTS_RENDER_TIMEOUT_MS: '60000',
        AGENCY_REPORTS_MAX_ATTEMPTS: '5',
        AGENCY_REPORTS_RETENTION_DAYS: '30',
        AGENCY_REPORTS_TENANT_PENDING_LIMIT: '10',
        AGENCY_REPORTS_USER_PER_MINUTE: '6',
      })).toMatchObject({
        renderer: 'inline', chromePath: '/usr/bin/chromium', maxDetailRows: 5000, assemblerIntervalMs: 500,
        tickIntervalMs: 30_000, renderTimeoutMs: 60_000, maxAttempts: 5, retentionDays: 30,
        tenantPendingLimit: 10, userPerMinute: 6,
      });
    });

    it('bounds the numbers and the renderer', () => {
      const bad: Array<Record<string, string>> = [
        { AGENCY_REPORTS_RENDERER: 'lambda' },
        { AGENCY_REPORTS_MAX_DETAIL_ROWS: '0' },
        { AGENCY_REPORTS_MAX_ATTEMPTS: '0' },
        { AGENCY_REPORTS_RETENTION_DAYS: 'forever' },
        { AGENCY_REPORTS_TENANT_PENDING_LIMIT: '0' },
        { AGENCY_REPORTS_USER_PER_MINUTE: '1.5' },
        { AGENCY_REPORTS_ASSEMBLER_INTERVAL_MS: '10' },
      ];
      for (const env of bad) {
        expect(reports(env), JSON.stringify(env)).toBeNull();
      }
    });

    it('sqs with its queue, callback base and a 32-character secret boots; the base loses its trailing slash', () => {
      expect(reports(SQS)).toMatchObject({
        renderer: 'sqs',
        sqsQueueUrl: SQS.AGENCY_REPORTS_SQS_QUEUE_URL,
        callbackBaseUrl: 'https://api.example.com',
        callbackSecret: 'x'.repeat(32),
      });
    });

    it('sqs without its settings fails boot, naming each missing one', () => {
      expect(messages({ AGENCY_REPORTS_RENDERER: 'sqs' })).toEqual([
        'agency.reports.sqsQueueUrl: AGENCY_REPORTS_RENDERER=sqs needs AGENCY_REPORTS_SQS_QUEUE_URL (the https:// queue URL)',
        "agency.reports.callbackBaseUrl: AGENCY_REPORTS_RENDERER=sqs needs AGENCY_REPORTS_CALLBACK_BASE_URL (the server's public base URL, http(s)://host, no path)",
        'agency.reports.callbackSecret: AGENCY_REPORTS_RENDERER=sqs needs AGENCY_REPORTS_CALLBACK_SECRET of at least 32 characters',
      ]);
      expect(messages({ ...SQS, AGENCY_REPORTS_CALLBACK_SECRET: 'x'.repeat(31) })).toEqual([
        'agency.reports.callbackSecret: AGENCY_REPORTS_RENDERER=sqs needs AGENCY_REPORTS_CALLBACK_SECRET of at least 32 characters',
      ]);
      expect(messages({ ...SQS, AGENCY_REPORTS_SQS_QUEUE_URL: 'report-jobs' })).toHaveLength(1);
      expect(messages({ ...SQS, AGENCY_REPORTS_CALLBACK_BASE_URL: 'api.example.com' })).toHaveLength(1);
      // A path would put the webhook under it (`/api/webhooks/…`), a route that 404s.
      expect(messages({ ...SQS, AGENCY_REPORTS_CALLBACK_BASE_URL: 'https://api.example.com/api' })).toHaveLength(1);
      expect(messages({ ...SQS, AGENCY_REPORTS_CALLBACK_BASE_URL: 'https://api.example.com' })).toHaveLength(0);
      expect(messages({ ...SQS, AGENCY_REPORTS_CALLBACK_SECRET: ' '.repeat(40) })).toHaveLength(1);
    });

    it('sqs without the S3 bucket fails boot, naming S3_AUDIO_BUCKET (runs would queue and never finish)', () => {
      const { S3_AUDIO_BUCKET: _bucket, AWS_ACCESS_KEY_ID: _id, AWS_SECRET_ACCESS_KEY: _secret, ...noS3 } = SQS;
      expect(messages(noS3)).toEqual([
        'agency.reports.renderer: AGENCY_REPORTS_RENDERER=sqs needs the S3 bucket the renderer reads and writes: '
          + 'set S3_AUDIO_BUCKET (with AWS_REGION, and AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY unless the instance role grants it)',
      ]);
      // Inline without a bucket still boots (it warns; a dev box may not have one).
      expect(reports({ AGENCY_REPORTS_RENDERER: 'inline' })).not.toBeNull();
    });

    it('the callback secret is used exactly as written: never trimmed, leading or trailing whitespace refused', () => {
      const secret = `${'x'.repeat(20)} ${'y'.repeat(20)}`; // inner whitespace is part of the value
      expect(reports({ ...SQS, AGENCY_REPORTS_CALLBACK_SECRET: secret })?.callbackSecret).toBe(secret);
      const refused = 'agency.reports.callbackSecret: AGENCY_REPORTS_CALLBACK_SECRET has leading or trailing whitespace: '
        + 'remove it here and in the renderer\'s copy (the callback is signed with the value exactly as written)';
      for (const padded of [` ${'x'.repeat(32)}`, `${'x'.repeat(32)}\n`, `${'x'.repeat(32)} `]) {
        expect(messages({ ...SQS, AGENCY_REPORTS_CALLBACK_SECRET: padded }), JSON.stringify(padded)).toEqual([refused]);
      }
      // Inline uses a configured secret too (the webhook verifies with it), so the rule holds there.
      expect(messages({ AGENCY_REPORTS_CALLBACK_SECRET: ' padded ' })).toEqual([refused]);
    });

    it('the previous secret (a rotation) is optional, read as written, and held to the same rules', () => {
      const previous = 'p'.repeat(32);
      expect(reports({ ...SQS, AGENCY_REPORTS_CALLBACK_SECRET_PREVIOUS: previous })?.callbackSecretPrevious).toBe(previous);
      expect(reports({ ...SQS, AGENCY_REPORTS_CALLBACK_SECRET_PREVIOUS: '' })?.callbackSecretPrevious).toBeUndefined();
      expect(messages({ ...SQS, AGENCY_REPORTS_CALLBACK_SECRET_PREVIOUS: 'p'.repeat(31) })).toEqual([
        'agency.reports.callbackSecretPrevious: AGENCY_REPORTS_CALLBACK_SECRET_PREVIOUS must be at least 32 characters, like the secret',
      ]);
      expect(messages({ ...SQS, AGENCY_REPORTS_CALLBACK_SECRET_PREVIOUS: ` ${previous}` })).toEqual([
        'agency.reports.callbackSecretPrevious: AGENCY_REPORTS_CALLBACK_SECRET_PREVIOUS has leading or trailing whitespace: '
          + 'remove it here and in the renderer\'s copy (the callback is signed with the value exactly as written)',
      ]);
    });

    it('inline needs none of the sqs settings', () => {
      expect(reports({ AGENCY_REPORTS_RENDERER: 'inline', AGENCY_REPORTS_CALLBACK_SECRET: 'short' })).toMatchObject({
        renderer: 'inline', callbackSecret: 'short',
      });
    });
  });

  it('reports every missing required value', () => {
    const result = parseConfig({});
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const paths = result.issues.map((i) => i.path.join('.'));
    expect(paths).toEqual(expect.arrayContaining(['db.url', 'redis.url']));
  });

  it('rejects an invalid NODE_ENV', () => {
    const result = parseConfig({ ...valid, NODE_ENV: 'staging' });
    expect(result.ok).toBe(false);
  });

  it('READYZ_DETAIL_TOKEN: unset or blank is off; set must be at least 32 characters', () => {
    const token = (env: Record<string, string>) => {
      const result = parseConfig({ ...valid, ...env });
      return result.ok ? { ok: true, token: result.config.server.readyzDetailToken } : { ok: false };
    };
    expect(token({})).toEqual({ ok: true, token: undefined });
    expect(token({ READYZ_DETAIL_TOKEN: '  ' })).toEqual({ ok: true, token: undefined });
    expect(token({ READYZ_DETAIL_TOKEN: 'short' })).toEqual({ ok: false });
    expect(token({ READYZ_DETAIL_TOKEN: 'x'.repeat(32) })).toEqual({ ok: true, token: 'x'.repeat(32) });
  });
});

describe('CORS_ALLOWED_ORIGINS', () => {
  const origins = (value: string | undefined) => {
    const result = parseConfig({ ...valid, ...(value === undefined ? {} : { CORS_ALLOWED_ORIGINS: value }) });
    return result.ok ? { ok: true, origins: result.config.server.corsAllowedOrigins } : { ok: false };
  };

  it('unset, blank or only commas is an empty list (no CORS)', () => {
    expect(origins(undefined)).toEqual({ ok: true, origins: [] });
    expect(origins('')).toEqual({ ok: true, origins: [] });
    expect(origins(' , ,')).toEqual({ ok: true, origins: [] });
  });

  it('splits on commas and trims each entry', () => {
    expect(origins(' https://app.example.com , https://staging.app.example.com,http://localhost:5175 ')).toEqual({
      ok: true,
      origins: ['https://app.example.com', 'https://staging.app.example.com', 'http://localhost:5175'],
    });
  });

  it('normalises each entry to the form a browser sends as Origin', () => {
    expect(origins('https://App.Example.com,https://app.example.com:443,http://localhost:80,https://app.example.com:8443')).toEqual({
      ok: true,
      origins: ['https://app.example.com', 'https://app.example.com', 'http://localhost', 'https://app.example.com:8443'],
    });
  });

  it('refuses anything that is not a bare http(s) origin', () => {
    for (const bad of ['*', 'https://app.example.com/', 'https://app.example.com/console', 'app.example.com', 'wss://app.example.com', 'https://app.example.com?x=1', 'https://app.example.com?', 'https://app.example.com#x', 'https://u:p@app.example.com', 'https://', 'not a url']) {
      expect(origins(bad), bad).toEqual({ ok: false });
    }
  });
});
